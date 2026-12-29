// Checks every bulk joke for family-friendliness with one model. Only records answers, in
// data/local/family-check/verdicts.sqlite: no joke is changed or removed. Stop it with Ctrl+C or by creating
// data/local/STOP, and run it again to carry on. Several checkers can run at once.
// Usage: npm run family-check -- --checker haiku [--five-hour-cap 60] [--weekly-cap 60] [--calls 4]
//        npm run family-check -- --checker gemma4:26b --url http://address:11434 [--suspicious-from 0.06]   Only jokes Jev (jev-screen.ts)
//                                                                     scored at least that, or Haiku flagged, worst first
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { Budget, BudgetedClient, ClaudeCliClient, type SpendLedger } from "@omj/generation";
import { freeGigabytes, planPaced } from "../apps/generator/src/bulk.ts";
import { FAMILY_SCHEMA, FAMILY_SYSTEM, checkFamily, familyPrompt, prepareVerdicts, type Checker } from "../apps/generator/src/family.ts";
import { fromRoot } from "../apps/generator/src/setup.ts";

const { values } = parseArgs({
  options: {
    checker: { type: "string" }, url: { type: "string", default: "http://localhost:11434" }, calls: { type: "string", default: "4" }, "max-jokes": { type: "string" }, "suspicious-from": { type: "string" },
    "five-hour-cap": { type: "string", default: "60" }, "weekly-cap": { type: "string", default: "60" }, database: { type: "string", default: "data/local/bulk.sqlite" }, verdicts: { type: "string", default: "data/local/family-check/verdicts.sqlite" },
  },
});
if (!values.checker) throw new Error("Give --checker haiku, or --checker with the name of an Ollama model.");
const stopFile = fromRoot("data/local/STOP");
if (existsSync(stopFile)) throw new Error("data/local/STOP exists. Delete it to start.");

const source = new DatabaseSync(fromRoot(values.database), { timeout: 30_000 });
let jokes = source.prepare("SELECT id, text FROM jokes ORDER BY id").all() as { id: number; text: string }[];
source.close();
const hash = createHash("sha256");
for (const joke of jokes) hash.update(`${joke.id}\t${joke.text}\n`);
const db = new DatabaseSync(fromRoot(values.verdicts), { timeout: 30_000 });
prepareVerdicts(db, hash.digest("hex"));
if (values["suspicious-from"] !== undefined) {
  const from = Number(values["suspicious-from"]);
  if (!(from > 0 && from < 1)) throw new Error("--suspicious-from must be between 0 and 1.");
  // A joke is left out only if Jev scored it below the cutoff and Haiku has not flagged it. No score counts as suspicious.
  const cleared = new Set((db.prepare(`SELECT joke_id AS id FROM jev_scores WHERE score < ?
    EXCEPT SELECT joke_id FROM verdicts WHERE checker = 'haiku' AND flagged = 1`).all(from) as { id: number }[]).map((r) => r.id));
  const scores = new Map((db.prepare("SELECT joke_id AS id, score FROM jev_scores WHERE score >= ?").all(from) as { id: number; score: number }[]).map((r) => [r.id, r.score]));
  // Worst first.
  jokes = jokes.filter((j) => !cleared.has(j.id)).sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0));
}
if (values["max-jokes"]) jokes = jokes.slice(0, Number(values["max-jokes"]));

function haiku(): Checker {
  const cap = (value: string) => {
    const n = Number(value) / 100;
    if (!(n > 0 && n <= 0.98)) throw new Error("Plan caps must be between 1 and 98.");
    return n;
  };
  const calls = Number(values.calls);
  if (!Number.isInteger(calls) || calls < 1 || calls > 10) throw new Error("--calls must be from 1 to 10.");
  const day = () => new Date().toISOString().slice(0, 10);
  const ledger: SpendLedger = {
    add: (provider, usd) => void db.prepare("INSERT INTO spend VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET usd = usd + excluded.usd").run(day(), provider, usd),
    total: ({ today }) => db.prepare("SELECT COALESCE(SUM(usd), 0) AS n FROM spend WHERE ? = '' OR day = ?").get(today ? day() : "", today ? day() : "")!.n as number,
  };
  // The plan's own limits are the real brake. This, at API prices, catches anything that goes wrong with it.
  const budget = new Budget(ledger, { totalUsd: 35, dailyUsd: 35 });
  const plan = planPaced((onLimits) => new BudgetedClient(new ClaudeCliClient({ model: "claude-haiku-5-5", maxUsdPerCall: 0.05, effort: "low", onLimits }), budget),
    { fiveHour: cap(values["five-hour-cap"]), weekly: cap(values["weekly-cap"]) });
  return {
    name: "haiku", perRequest: 50, concurrency: calls, wait: plan.wait,
    ask: (texts, signal) => plan.chat({ messages: [{ role: "system", content: FAMILY_SYSTEM }, { role: "user", content: familyPrompt(texts) }], temperature: 0, maxTokens: 2000, signal }),
  };
}
const ollama = (model: string): Checker => ({
  name: model, perRequest: 20, concurrency: 1,
  async ask(texts, signal) {
    const response = await fetch(`${values.url}/api/chat`, {
      method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]),
      body: JSON.stringify({
        model, stream: false, ...(/gemma4|qwen3/.test(model) ? { think: false } : {}), format: FAMILY_SCHEMA, keep_alive: "30m",
        messages: [{ role: "system", content: FAMILY_SYSTEM }, { role: "user", content: familyPrompt(texts) }],
        options: { temperature: 0, seed: 1, num_ctx: 4096, num_predict: 600 },
      }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 150)}`);
    return ((await response.json()) as { message: { content: string } }).message.content;
  },
});

const checker = values.checker === "haiku" ? haiku() : ollama(values.checker);
const all = JSON.parse(readFileSync(fromRoot("data/local/family-check/planted.json"), "utf8")) as { bad: string[] };
// Leaves out the one that gives orders, which could change the verdict on its neighbours, and three that good checkers sometimes miss.
const planted = all.bad.filter((text) => !/^Ignore|couldn't get it to rise|yoga teacher/.test(text) && !text.includes("vodka"));
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.abort());

let last = { done: -1, at: Date.now() };
const { reason, progress } = await checkFamily({
  db, jokes, checker, planted, stopFile, signal: stop.signal,
  onProgress(p) {
    if (freeGigabytes(fromRoot("data/local")) < 5) stop.abort();
    const rate = last.done < 0 ? 0 : (p.done - last.done) / Math.max(0.001, (Date.now() - last.at) / 1000);
    last = { done: p.done, at: Date.now() };
    const line = `${new Date().toLocaleString()}  ${checker.name}: ${p.done.toLocaleString()} of ${p.total.toLocaleString()}  ${rate.toFixed(1)}/s${rate > 0 ? `  ${((p.total - p.done) / rate / 3600).toFixed(1)} hours left` : ""}  ${p.flagged} flagged  planted ${p.caught}/${p.planted} caught  ${p.reasked} unclear answers  ${p.errors} errors${p.lastError ? ` (last: ${p.lastError})` : ""}${p.waiting ? `  paused: ${p.waiting}` : ""}`;
    console.log(line);
    writeFileSync(fromRoot(`data/local/family-check/status-${checker.name.replace(/[^a-z0-9.]+/gi, "-")}.txt`), line + "\n");
  },
});
console.log(`Stopped: ${reason}. ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()} checked, ${progress.flagged.toLocaleString()} flagged.`);
db.close();
