// JokeBench: every model writes one joke about each of the same subjects, ten to a request, with the same instructions.
// Nothing is thrown away: a joke that is missing or broken counts against its model. Requests are only repeated when a service
// fails, never because the jokes were bad. Saves as it goes and carries on when run again.
// By default it only uses models that add no bill: OpenRouter's ":free" ones (it refuses to pay), Ollama on this Mac, and the
// owner's Claude and ChatGPT plans. With --paid-usd it uses only OpenRouter's paid general chat models instead: those estimated
// at 10 cents or less per 100 jokes and not already covered for free. --paid-usd caps everything the paid runs ever spend.
// Usage: npx tsx --env-file=.env.local scripts/jokebench-write.ts [--jokes 100] [--only TEXT] [--claude-usd 3 | --paid-usd 5 [--list]]
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { cleanDisplayText, structuralProblem } from "@omj/deduplication";
import { ClaudeCliClient } from "@omj/generation";
import { screenLocally } from "@omj/moderation";
import { ConceptLibrary } from "@omj/prompts";
import { bulkPrompt, pickSubjects, type Subject } from "../apps/generator/src/bulk.ts";
import { fromRoot } from "../apps/generator/src/setup.ts";

const { values } = parseArgs({ options: { jokes: { type: "string", default: "100" }, only: { type: "string" }, "claude-usd": { type: "string", default: "3" }, "paid-usd": { type: "string" }, list: { type: "boolean" } } });
const count = Number(values.jokes);
if (!(Number.isInteger(count) && count > 0 && count % 10 === 0)) throw new Error("--jokes must be a multiple of 10.");
const db = new DatabaseSync(fromRoot("data/local/jokebench.sqlite"), { timeout: 30_000 });
db.exec(`PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS subjects (n INTEGER PRIMARY KEY, subject TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS calls (model TEXT NOT NULL, batch INTEGER NOT NULL, answer TEXT NOT NULL, seconds REAL NOT NULL, tokens_out INTEGER, plan_usd REAL NOT NULL, at TEXT NOT NULL, PRIMARY KEY (model, batch));
CREATE TABLE IF NOT EXISTS jokes (model TEXT NOT NULL, n INTEGER NOT NULL REFERENCES subjects, text TEXT, problem TEXT, PRIMARY KEY (model, n));`);

// ---- The subjects: chosen once, all different, and only ever added to ----
const library = ConceptLibrary.load();
const have = new Set((db.prepare("SELECT subject FROM subjects").all() as { subject: string }[]).map((r) => r.subject));
for (let seed = 2; have.size < count; seed += 2) for (const s of pickSubjects(seed, library)) {
  if (have.size >= count || have.has(s.first.text)) continue;
  have.add(s.first.text);
  db.prepare("INSERT INTO subjects VALUES (?, ?)").run(have.size, s.first.text);
}
const subjects = (db.prepare("SELECT subject FROM subjects ORDER BY n LIMIT ?").all(count) as { subject: string }[]).map((r) => r.subject);

// ---- The models ----
interface Answer { text: string; tokensOut?: number; planUsd?: number }
class GiveUp extends Error {}
/** Stops every model on the same plan, not just the one that asked. */
class PlanUsedUp extends Error {}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
interface Lane { atOnce: number; models: { id: string; ask(prompt: string): Promise<Answer> }[] }

interface Listed { id: string; pricing: { prompt: string; completion: string }; architecture: { output_modalities: string[] }; supported_parameters: string[]; reasoning?: { mandatory?: boolean } }
const listed = ((await (await fetch("https://openrouter.ai/api/v1/models")).json()) as { data: Listed[] }).data;
// OpenRouter allows 20 free requests a minute.
let nextFree = 0;
const freeLane: Lane = { atOnce: 4, models: listed.filter((m) => m.id.endsWith(":free") && !m.id.startsWith("~") && !m.id.includes("toolcall")).map((m) => ({ id: `openrouter/${m.id}`, async ask(prompt) {
  const at = Math.max(Date.now(), nextFree);
  nextFree = at + 3500;
  await pause(at - Date.now());
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "content-type": "application/json" }, signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({ model: m.id, messages: [{ role: "user", content: prompt }], temperature: 1, max_tokens: 6000, reasoning: m.reasoning?.mandatory ? { effort: "low" } : { enabled: false }, provider: { max_price: { prompt: 0, completion: 0 } } }),
  });
  const body = (await response.json()) as { error?: { message: string }; usage?: { cost?: number; completion_tokens?: number }; choices?: { message?: { content?: string } }[] };
  if (!response.ok || body.error) {
    const why = `HTTP ${response.status} ${body.error?.message.slice(0, 200)}`;
    if ([400, 401, 402, 403, 404].includes(response.status) || /per-day|daily/i.test(why)) throw new GiveUp(why);
    throw new Error(why);
  }
  if ((body.usage?.cost ?? 0) > 0) throw new GiveUp(`it charged $${body.usage!.cost}`);
  return { text: body.choices?.[0]?.message?.content ?? "", tokensOut: body.usage?.completion_tokens };
} })) };

const LOCAL = ["gemma3:270m", "granite4:350m", "smollm2:360m", "qwen3:0.6b", "qwen3.5:0.8b", "granite4:1b", "gemma3:1b", "llama3.2:1b", "qwen3.5:4b", "gemma4:e4b", "qwen3:8b"];
const localLane: Lane = { atOnce: 1, models: LOCAL.map((model) => ({ id: `ollama/${model}`, async ask(prompt) {
  const response = await fetch("http://localhost:11434/api/chat", {
    method: "POST", signal: AbortSignal.timeout(300_000),
    body: JSON.stringify({ model, stream: false, ...(model.startsWith("qwen") || model.startsWith("gemma4") ? { think: false } : {}), options: { temperature: 1, num_predict: 1000 }, messages: [{ role: "user", content: prompt }] }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
  const body = (await response.json()) as { message: { content: string }; eval_count?: number };
  return { text: body.message.content, tokensOut: body.eval_count };
} })) };

const CLAUDE = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-5-6", "claude-opus-5-5", "claude-opus-5-6"];
const claudeCap = Number(values["claude-usd"]);
let claudeUsd = db.prepare("SELECT COALESCE(SUM(plan_usd), 0) AS n FROM calls").get()!.n as number;
const claudeLane: Lane = { atOnce: 3, models: CLAUDE.map((model) => {
  const client = new ClaudeCliClient({ model, maxUsdPerCall: 0.25, effort: "low" });
  return { id: `claude/${model}`, async ask(prompt) {
    if (claudeUsd > claudeCap) throw new GiveUp(`stopped at $${claudeCap} of plan use`);
    const a = await client.chat({ messages: [{ role: "system", content: "You write jokes." }, { role: "user", content: prompt }], temperature: 1, maxTokens: 4000 });
    claudeUsd += a.costUsd;
    return { text: a.text, tokensOut: a.outputTokens, planUsd: a.costUsd };
  } };
}) };

const CHATGPT = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-luna"];
const workspace = fromRoot("data/local/codex");
mkdirSync(workspace, { recursive: true });
const chatgptLane: Lane = { atOnce: 3, models: CHATGPT.map((model) => ({ id: `chatgpt/${model}`, ask: (prompt) => new Promise<Answer>((resolve, reject) => {
  // It needs none of this project's keys.
  const { TYPESAFE_API_KEY: _, OPENROUTER_API_KEY: __, ...env } = process.env;
  const child = spawn("codex", ["exec", "-m", model, "-s", "read-only", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--json", "-c", "model_reasoning_effort=low", "-"], { cwd: workspace, env, stdio: "pipe", timeout: 180_000 });
  let out = "", problem = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (problem += chunk));
  child.on("error", reject);
  child.on("close", () => {
    try {
      const events = out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
      resolve({ text: events.findLast((e) => e.item?.type === "agent_message").item.text, tokensOut: events.find((e) => e.type === "turn.completed")?.usage.output_tokens });
    } catch {
      // Codex puts the reason in its events; what it prints elsewhere is mostly warnings.
      const why = /"message":"([^"]+)"/.exec(out)?.[1] ?? (problem.slice(-300) || "no answer");
      reject(/usage limit/i.test(why) ? new PlanUsedUp(why) : /not supported|does not exist/i.test(why) ? new GiveUp(why) : new Error(why));
    }
  });
  child.stdin.end(`Do not use any tools.\n\n${prompt}`);
}) })) };

// ---- Paid models ----
const paidCap = values["paid-usd"] === undefined ? 0 : Number(values["paid-usd"]);
if (!(paidCap >= 0 && paidCap <= 10)) throw new Error("--paid-usd must be between 0 and 10.");
db.exec("CREATE TABLE IF NOT EXISTS paid (model TEXT NOT NULL, usd REAL NOT NULL, note TEXT, at TEXT NOT NULL)");
const paidTotal = () => db.prepare("SELECT COALESCE(SUM(usd), 0) AS n FROM paid").get()!.n as number;
const paidBy = (model: string) => db.prepare("SELECT COALESCE(SUM(usd), 0) AS n FROM paid WHERE model = ?").get(model)!.n as number;
const charge = (model: string, usd: number, note: string | null) => db.prepare("INSERT INTO paid VALUES (?, ?, ?, ?)").run(model, usd, note, new Date().toISOString());
const MODEL_CAP = 0.25; // For a model that thinks far more than estimated.
const MAX_TOKENS = 6000;
let reserved = 0;
const SPECIAL = /guard|embed|rerank|image|audio|tts|ocr|router|auto|morph|relace|search|deep-research|coder|codestral|codex|code$|code-|translate|scaledown|typesafe|perplexity|vision|-vl|transcribe|realtime|computer|robotics|cyber|legal|voxtral|pixtral|ui-tars|schematron|hy-mt|switchyard|customtools|multi-agent|omni|glm-.*v|perceptron|glimpse|savant|chat-latest|^juice\/|openai\/.*-pro$/;
const onPlans = new Set([...CLAUDE.map((m) => `anthropic/${m.replace(/-(\d)-(\d)$/, "-$1.$2")}`), ...CHATGPT.map((m) => `openai/${m}`)]);
const doneFree = new Set((db.prepare("SELECT model FROM calls WHERE model LIKE 'openrouter/%:free' GROUP BY model HAVING COUNT(*) >= 10").all() as { model: string }[]).map((r) => r.model.slice(11, -5)));
const paidModels = listed.map((m) => ({ ...m, usdIn: Number(m.pricing.prompt), usdOut: Number(m.pricing.completion) })).filter((m) =>
  !m.id.includes(":") && !m.id.startsWith("~") && !m.id.startsWith("openrouter/") && !SPECIAL.test(m.id) && !onPlans.has(m.id) && !doneFree.has(m.id) && m.architecture.output_modalities.join() === "text"
  && m.usdIn > 0 && m.usdOut > 0 && 100 * (m.usdIn * 20 + m.usdOut * (35 + (m.reasoning?.mandatory ? 150 : 0))) <= 0.1);
if (values.list) {
  console.log(`${paidModels.length} paid models from ${new Set(paidModels.map((m) => m.id.split("/")[0])).size} makers:\n${paidModels.map((m) => m.id).join(" ")}`);
  process.exit();
}
const paidLane: Lane = { atOnce: 40, models: paidModels.map((m) => {
  const id = `openrouter/${m.id}`;
  let plainRequest = false;
  return { id, async ask(prompt) {
    // Hosts may charge more than the listed price, up to this limit, and the worst case is set aside before asking.
    const worst = 1.5 * (m.usdIn * 600 + m.usdOut * MAX_TOKENS);
    if (paidBy(id) >= MODEL_CAP) throw new GiveUp(`reached $${MODEL_CAP} for one model`);
    while (paidTotal() + reserved + worst > paidCap) {
      if (reserved < 1e-9) throw new PlanUsedUp(`the $${paidCap} cap`);
      await pause(500);
    }
    reserved += worst;
    try {
      const reasoning = plainRequest ? undefined : m.reasoning?.mandatory ? { effort: "low" } : m.supported_parameters.includes("reasoning") ? { enabled: false } : undefined;
      let response, body;
      try {
        response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST", headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "content-type": "application/json" }, signal: AbortSignal.timeout(180_000),
          body: JSON.stringify({ model: m.id, messages: [{ role: "user", content: prompt }], temperature: 1, max_tokens: MAX_TOKENS, reasoning, provider: { max_price: { prompt: m.usdIn * 1.5e6, completion: m.usdOut * 1.5e6 } } }),
        });
        body = (await response.json()) as { error?: { message: string }; usage?: { cost?: number; completion_tokens?: number }; choices?: { finish_reason?: string; message?: { content?: string } }[] };
      } catch (error) {
        // It may still have been billed.
        charge(id, worst, "no answer, charged in full");
        throw error;
      }
      if (!response.ok || body.error) {
        const why = `HTTP ${response.status} ${body.error?.message.slice(0, 200)}`;
        if (response.status === 402) throw new PlanUsedUp(why);
        if (response.status === 400 && reasoning) { plainRequest = true; throw new Error(why); }
        if ([400, 401, 403, 404].includes(response.status)) throw new GiveUp(why);
        throw new Error(why);
      }
      charge(id, body.usage?.cost ?? worst, body.usage?.cost === undefined ? "no cost given, charged in full" : null);
      const choice = body.choices?.[0];
      if (choice?.finish_reason === "error" || (!choice?.message?.content && !body.usage?.completion_tokens)) throw new Error("the service returned nothing");
      return { text: choice?.message?.content ?? "", tokensOut: body.usage?.completion_tokens };
    } finally {
      reserved -= worst;
    }
  } };
}) };

// ---- Writing ----
const saveCall = db.prepare("INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, ?)");
const saveJoke = db.prepare("INSERT INTO jokes VALUES (?, ?, ?, ?)");
function read(answer: string): { text: string | null; problem: string | null }[] {
  const lines = new Map<number, string>();
  for (const line of answer.replace(/^[\s\S]*<\/think>/, "").split("\n")) {
    const match = /^[\s*]*(\d+)[.):][\s*]*(.+)$/.exec(line);
    // Bold and italic marks are formatting, not part of the joke.
    if (match && !lines.has(Number(match[1]))) lines.set(Number(match[1]), cleanDisplayText(match[2]!.replaceAll("*", "")));
  }
  return Array.from({ length: 10 }, (_, i) => {
    const text = lines.get(i + 1) || null;
    return { text, problem: text === null ? "missing" : structuralProblem(text) ?? (screenLocally(text).decision === "safe" ? null : "word screen") };
  });
}
function keep(model: string, batch: number, a: Answer, seconds: number) {
  db.exec("BEGIN IMMEDIATE");
  saveCall.run(model, batch, a.text, seconds, a.tokensOut ?? null, a.planUsd ?? 0, new Date().toISOString());
  for (const [i, joke] of read(a.text).entries()) saveJoke.run(model, batch * 10 + i + 1, joke.text, joke.problem);
  db.exec("COMMIT");
}
// Saved answers are read again each time, so a better reader also fixes earlier jokes. A changed joke loses its score.
db.exec("CREATE TABLE IF NOT EXISTS scores (model TEXT NOT NULL, n INTEGER NOT NULL, judge TEXT NOT NULL, score REAL NOT NULL, usd REAL NOT NULL, PRIMARY KEY (model, n, judge))");
let reread = 0;
for (const c of db.prepare("SELECT model, batch, answer FROM calls").all() as { model: string; batch: number; answer: string }[]) for (const [i, joke] of read(c.answer).entries()) {
  const n = c.batch * 10 + i + 1;
  if (!db.prepare("UPDATE jokes SET text = ?, problem = ? WHERE model = ? AND n = ? AND text IS NOT ?").run(joke.text, joke.problem, c.model, n, joke.text).changes) continue;
  db.prepare("DELETE FROM scores WHERE model = ? AND n = ?").run(c.model, n);
  reread++;
}
if (reread) console.log(`${reread} saved jokes read again.`);
await Promise.all((paidCap ? [paidLane] : [freeLane, localLane, claudeLane, chatgptLane]).map(async (lane) => {
  const stopped = new Map<string, string>();
  const tasks = lane.models.filter((m) => !values.only || m.id.includes(values.only)).flatMap((m) => Array.from({ length: count / 10 }, (_, batch) => ({ m, batch })))
    .filter(({ m, batch }) => !db.prepare("SELECT 1 FROM calls WHERE model = ? AND batch = ?").get(m.id, batch));
  // A plan may run out part way, so its models take turns and end up with about as many jokes each.
  if (lane === chatgptLane || lane === paidLane) tasks.sort((a, b) => a.batch - b.batch);
  await Promise.all(Array.from({ length: lane.atOnce }, async () => {
    for (let task = tasks.shift(); task; task = tasks.shift()) {
      const { m, batch } = task;
      const about: Subject[] = subjects.slice(batch * 10, batch * 10 + 10).map((text) => ({ first: { text } as Subject["first"] }));
      for (let attempt = 1; !stopped.has(m.id); attempt++) {
        const started = performance.now();
        try {
          keep(m.id, batch, await m.ask(bulkPrompt(about)), (performance.now() - started) / 1000);
          break;
        } catch (error) {
          const why = String(error instanceof Error ? error.message : error).slice(0, 220);
          if (error instanceof PlanUsedUp) {
            if (!stopped.has(m.id)) console.log(`${m.id} and the rest of its plan stopped: ${why}`);
            for (const other of lane.models) stopped.set(other.id, why);
          } else if (error instanceof GiveUp || attempt === 5) { stopped.set(m.id, why); console.log(`${m.id} stopped: ${why}`); } else await pause(attempt * 10_000);
        }
      }
    }
  }));
  for (const m of lane.models) {
    const r = db.prepare("SELECT COUNT(*) AS calls, SUM(tokens_out) AS t, AVG(seconds) AS s FROM calls WHERE model = ?").get(m.id)!;
    if (r.calls) console.log(`${m.id}: ${r.calls} of ${count / 10} requests, ${((r.t as number) / ((r.calls as number) * 10)).toFixed(0)} tokens a joke, ${(r.s as number).toFixed(0)} s a request`);
  }
}));
if (paidCap) console.log(`Paid models: $${paidTotal().toFixed(3)} of the $${paidCap} cap.`);
console.log(`Finished. Claude plan use so far: $${claudeUsd.toFixed(2)} at API prices.`);
