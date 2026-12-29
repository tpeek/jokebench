// Checks whether a model can judge humor at all, before trusting its ratings.
// Usage: npm run benchmark:humor -- --config config/claude.json   (uses its "humor" model)
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { LlmHumorJudge } from "@omj/evaluation";
import { Budget, BudgetedClient } from "@omj/generation";
import { loadConfig } from "../apps/generator/src/config.ts";
import { createChatClient, fromRoot } from "../apps/generator/src/setup.ts";

const { values } = parseArgs({ options: { config: { type: "string", default: "config/claude.json" } } });
const config = loadConfig(fromRoot(values.config));
if (!config.humor) throw new Error(`${values.config} has no "humor" model.`);
let spent = 0;
const ledger = { add: (_: string, usd: number) => void (spent += usd), total: () => spent };
const judge = new LlmHumorJudge(new BudgetedClient(createChatClient(config.humor), new Budget(ledger, config.spending)));
const { pairs } = JSON.parse(readFileSync(fromRoot("data/benchmarks/humor.json"), "utf8")) as { pairs: { kind: "classic" | "fresh"; funny: string; flat: string }[] };

console.log(`Judge: ${judge.id}\n`);
const started = performance.now();
let calls = 0;
const results = [];
for (const pair of pairs) {
  const funny = (await judge.evaluate(pair.funny)).humorScore!;
  const flat = (await judge.evaluate(pair.flat)).humorScore!;
  // Both ways round: the joke is first, then second.
  const first = (await judge.compare(pair.funny, pair.flat)) === 1;
  const second = (await judge.compare(pair.flat, pair.funny)) === 2;
  calls += 4;
  results.push({ kind: pair.kind, funny, flat, first, second });
  console.log(`${pair.kind.padEnd(8)} joke ${funny.toFixed(2)}  flat ${flat.toFixed(2)}  ${funny > flat ? "ok   " : funny === flat ? "tie  " : "WRONG"}  compare ${first && second ? "ok" : first || second ? "depends on order" : "WRONG"}  ${JSON.stringify(pair.funny.slice(0, 50))}`);
}
for (const kind of ["classic", "fresh"] as const) {
  const mine = results.filter((r) => r.kind === kind);
  // Chance that a random joke outscores a random flat line. 0.5 is guessing, 1 is perfect.
  const wins = mine.flatMap((a) => mine.map((b) => (a.funny > b.flat ? 1 : a.funny === b.flat ? 0.5 : 0)));
  const separation = wins.reduce<number>((s, w) => s + w, 0) / wins.length;
  const right = mine.reduce((s, r) => s + Number(r.first) + Number(r.second), 0);
  console.log(`\n${kind}: scoring separates jokes from flat lines ${separation.toFixed(2)} (0.5 is guessing); comparing is right ${right} of ${mine.length * 2} times`);
}
console.log(`\n${((performance.now() - started) / 1000 / calls).toFixed(1)}s a call, $${spent.toFixed(4)} at API prices.`);
