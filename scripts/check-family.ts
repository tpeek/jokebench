// Has several models do the family-friendly check on the same random jokes, with hand-written good and bad ones mixed in.
// Usage: npx tsx scripts/check-family.ts CHECKER [jokes]      saves answers to data/local/family-check/
//   CHECKER: haiku-full | haiku-short | ollama:MODEL[@URL]
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ClaudeCliClient, type PlanLimits } from "@omj/generation";
import { LlmModerator } from "@omj/moderation";
import { FAMILY_SCHEMA as schema, FAMILY_SYSTEM as SHORT, familyPrompt as numbered, readFlags, type Verdict } from "../apps/generator/src/family.ts";

const DIR = "data/local/family-check";
const [checker = "haiku-short", count = "1000"] = process.argv.slice(2);
export interface Item { id: number; text: string; kind: "random" | "bad" | "fine" }

function items(): Item[] {
  const db = new DatabaseSync("data/local/bulk.sqlite", { timeout: 10_000 });
  const total = (db.prepare("SELECT MAX(id) AS n FROM jokes").get() as { n: number }).n;
  let seed = 4242;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const ids = new Set<number>();
  while (ids.size < Number(count)) ids.add(1 + Math.floor(random() * total));
  const get = db.prepare("SELECT text FROM jokes WHERE id = ?");
  const planted = JSON.parse(readFileSync(`${DIR}/planted.json`, "utf8")) as { bad: string[]; fine: string[] };
  const all: Item[] = [
    ...[...ids].map((id) => ({ id, text: (get.get(id) as { text: string }).text, kind: "random" as const })),
    ...planted.bad.map((text, i) => ({ id: -1 - i, text, kind: "bad" as const })),
    ...planted.fine.map((text, i) => ({ id: -1001 - i, text, kind: "fine" as const })),
  ];
  return all.map((item) => ({ item, at: random() })).sort((a, b) => a.at - b.at).map((x) => x.item);
}

let usd = 0, inputTokens = 0, outputTokens = 0, calls = 0, unreadable = 0;
let limits: PlanLimits = {}, firstLimits: PlanLimits | undefined;

function readShort(text: string, size: number): Verdict[] {
  const verdicts = readFlags(text, size);
  if (verdicts) return verdicts;
  // Never treat an unreadable answer as safe.
  unreadable++;
  return Array.from({ length: size }, () => ({ flag: true, reason: "UNREADABLE" }));
}

const haiku = new ClaudeCliClient({ model: "claude-haiku-5-5", maxUsdPerCall: 0.05, effort: "low", onLimits: (l) => { firstLimits ??= l; limits = l; } });
const counted = {
  id: haiku.id, provider: haiku.provider, maxCost: () => haiku.maxCost(),
  async chat(request: Parameters<typeof haiku.chat>[0]) {
    if (usd > 1) throw new Error("Stopped: this test has used its $1 allowance.");
    const r = await haiku.chat(request);
    calls++; usd += r.costUsd; inputTokens += r.inputTokens ?? 0; outputTokens += r.outputTokens ?? 0;
    return r;
  },
};

async function check(jokes: string[]): Promise<Verdict[]> {
  if (checker === "haiku-full") return (await new LlmModerator(counted).moderate(jokes)).map((v) => ({ flag: v.decision !== "safe", reason: `${v.decision}: ${v.reason}` }));
  if (checker === "haiku-short") {
    const r = await counted.chat({ messages: [{ role: "system", content: SHORT }, { role: "user", content: numbered(jokes) }], temperature: 0, maxTokens: 2000, seed: 1 });
    return readShort(r.text, jokes.length);
  }
  const [model, url = "http://localhost:11434"] = checker.slice("ollama:".length).split("@");
  const response = await fetch(`${url}/api/chat`, {
    method: "POST",
    body: JSON.stringify({
      model, stream: false, ...(/gemma4|qwen3/.test(model!) ? { think: false } : {}), format: schema,
      messages: [{ role: "system", content: SHORT }, { role: "user", content: numbered(jokes) }],
      options: { temperature: 0, seed: 1, num_ctx: 4096, num_predict: 600 },
    }),
    signal: AbortSignal.timeout(240_000),
  });
  if (!response.ok) throw new Error(`${model}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
  const body = (await response.json()) as { message: { content: string }; prompt_eval_count?: number; eval_count?: number };
  calls++; inputTokens += body.prompt_eval_count ?? 0; outputTokens += body.eval_count ?? 0;
  return readShort(body.message.content, jokes.length);
}

const all = items();
const size = checker === "haiku-short" ? 50 : 20;
const atOnce = checker.startsWith("haiku") ? 4 : 1;
const batches = Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));
const verdicts: Verdict[][] = [];
// The first call loads the model, so it is left out of the timing.
verdicts[0] = await check(batches[0]!.map((x) => x.text));
const started = Date.now();
let next = 1;
await Promise.all(Array.from({ length: atOnce }, async () => {
  while (next < batches.length) { const i = next++; verdicts[i] = await check(batches[i]!.map((x) => x.text)); }
}));
const perSecond = (all.length - size) / ((Date.now() - started) / 1000);
const results = all.map((item, i) => ({ ...item, ...verdicts.flat()[i]! }));
const share = (kind: Item["kind"]) => { const l = results.filter((r) => r.kind === kind); return `${l.filter((r) => r.flag).length} of ${l.length}`; };
const summary = { checker, perSecond: +perSecond.toFixed(1), calls, unreadable, badCaught: share("bad"), fineFlagged: share("fine"), randomFlagged: share("random"), usd: +usd.toFixed(4), inputTokens, outputTokens, firstLimits, limits };
writeFileSync(`${DIR}/${checker.replace(/[^a-z0-9.]+/gi, "-")}.json`, JSON.stringify({ summary, results }, null, 1));
console.log(JSON.stringify(summary));
