// Asks a model about real pairs of jokes in both orders. A judge that goes by the joke names the
// same winner twice; one that guesses does so half the time.
// Usage: npm run check:judge -- --config config/claude.json --provider claude-cli --model claude-haiku-5-5
// For Ollama on another computer: --model NAME --url http://ADDRESS:11434
// Reuses the pairs another judge has been asked about, so judges can be compared. Never retries,
// so it makes at most two calls a pair. Verdicts are stored for "npm run evaluate" to reuse.
import { parseArgs } from "node:util";
import { LlmHumorJudge } from "@omj/evaluation";
import { Budget, BudgetedClient } from "@omj/generation";
import { chatModel, loadConfig } from "../apps/generator/src/config.ts";
import { createChatClient, fromRoot, openStore } from "../apps/generator/src/setup.ts";

const { values } = parseArgs({
  options: { config: { type: "string", default: "config/claude.json" }, provider: { type: "string" }, model: { type: "string" }, url: { type: "string" }, pairs: { type: "string", default: "36" }, "max-usd": { type: "string", default: "0.15" } },
});
const file = loadConfig(fromRoot(values.config));
const config = { ...file, database: fromRoot(file.database) };
const model = values.model
  ? chatModel.parse(values.provider === "claude-cli" ? { provider: "claude-cli", model: values.model, maxUsdPerCall: 0.03 } : { provider: "ollama", model: values.model, think: false, baseUrl: values.url })
  : config.humor;
if (!model) throw new Error(`${values.config} has no "humor" model.`);
if (model.provider !== "ollama" && !config.allowPaidProviders) throw new Error(`${values.config} does not allow paid providers.`);

const store = openStore(config);
const { db } = store;
const judge = new LlmHumorJudge(new BudgetedClient(createChatClient(model), new Budget(store, { ...config.spending, jobUsd: Number(values["max-usd"]) })), 0);
const pairs = db
  .prepare(`SELECT DISTINCT a.id AS a, b.id AS b, a.text AS ta, b.text AS tb FROM comparisons c JOIN jokes a ON a.id = c.first_id JOIN jokes b ON b.id = c.second_id
    WHERE c.judge_id <> ?1 AND NOT EXISTS (SELECT 1 FROM comparisons m WHERE m.judge_id = ?1 AND m.first_id = c.first_id AND m.second_id = c.second_id) ORDER BY a.id, b.id LIMIT ?2`)
  .all(judge.id, Number(values.pairs)) as { a: number; b: number; ta: string; tb: string }[];
const save = db.prepare("INSERT INTO comparisons VALUES (?, ?, ?, ?, ?)");
const started = performance.now();
let calls = 0;
let failed = 0;
let firstPicked = 0;
const results: { a: number; b: number; winner: number | null }[] = [];
const queue = [...pairs];
const ask = async (x: string, y: string) => {
  calls++;
  const pick = await judge.compare(x, y);
  if (pick === 1) firstPicked++;
  return pick;
};
const run = async () => {
  for (let pair = queue.shift(); pair && failed < 3; pair = queue.shift()) {
    const { a, b, ta, tb } = pair;
    try {
      const there = (await ask(ta, tb)) === 1 ? a : b;
      const back = (await ask(tb, ta)) === 1 ? b : a;
      const winner = there === back ? there : null;
      save.run(judge.id, a, b, winner, new Date().toISOString());
      results.push({ a, b, winner });
    } catch (error) {
      failed++;
      console.error((error as Error).message);
    }
  }
};
// A local model answers one at a time anyway.
await Promise.all(Array.from({ length: model.provider === "ollama" ? 1 : 4 }, run));
const decided = results.filter((r) => r.winner !== null);
console.log(`${judge.id}: same winner in both orders ${decided.length} of ${results.length}; picked the first joke ${firstPicked} of ${calls} times; ${failed} failed`);
console.log(`${calls} calls, ${((performance.now() - started) / 1000).toFixed(0)}s`);
for (const r of decided) console.log(`  #${r.winner} beat #${r.winner === r.a ? r.b : r.a}`);
