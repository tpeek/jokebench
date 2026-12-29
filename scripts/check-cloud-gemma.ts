// Runs the pairs from check-panel.ts through gemma4:26b on OpenRouter, one host at a time, and compares its picks with the
// MacBook Pro's and with people's ratings. Answers and spending are kept, so running it again only asks for what is missing.
// Usage: npx tsx --env-file=.env.local scripts/check-cloud-gemma.ts --usd 0.05 [--pairs 528] [--at-once 16] HOST ...
// Data: HaHackathon: testing only, never commit or publish it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { LlmHumorJudge } from "@omj/evaluation";
import { fromRoot } from "../apps/generator/src/setup.ts";
import { CloudGemma } from "./cloud-gemma.ts";

const { values, positionals: hosts } = parseArgs({ allowPositionals: true, options: { usd: { type: "string" }, pairs: { type: "string", default: "528" }, "at-once": { type: "string", default: "16" } } });
const cap = Number(values.usd), atOnce = Number(values["at-once"]);
if (!(cap > 0 && cap <= 1) || !(atOnce > 0) || !hosts.length) throw new Error("Give --usd (up to 1) and at least one host.");
const folder = fromRoot("data/local/hahackathon");
const jokes = (JSON.parse(readFileSync(`${folder}/prepared.json`, "utf8")) as { jokes: { text: string; rating: number }[] }).jokes;
interface Pair { a: number; b: number; set: string; jev: number; gemma: number }
const all = JSON.parse(readFileSync(`${folder}/panel-pairs.json`, "utf8")) as Pair[];
// Spread evenly, so that a small try covers both sets.
const step = Math.max(1, all.length / Number(values.pairs));
const pairs = Array.from({ length: Math.min(all.length, Number(values.pairs)) }, (_, i) => all[Math.floor(i * step)]!);
const file = `${folder}/cloud-gemma.json`;
const kept: { usd: number; leans: Record<string, Record<string, number>> } = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { usd: 0, leans: {} };
const key = (p: Pair) => `${p.a}-${p.b}`;

const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
const spread = (x: number[]) => Math.sqrt(mean(x.map((v) => v * v)));
const hit = (v: number, p: Pair) => (v === 0 ? 0.5 : Number(v > 0 === jokes[p.a]!.rating > jokes[p.b]!.rating));
const percent = (x: number[]) => (x.length ? `${(100 * mean(x)).toFixed(0)}%` : "-");
const jevScale = spread(all.map((p) => p.jev));
function show(name: string, list: Pair[], leans: number[]) {
  const scale = spread(leans);
  const mixed = list.map((p, i) => p.jev / jevScale + leans[i]! / scale);
  const on = (score: number[], set: string) => percent(list.flatMap((p, i) => (p.set === set ? [hit(score[i]!, p)] : [])));
  console.log(`${name.padEnd(28)} alone: any ${on(leans, "any")}, finalists ${on(leans, "finalists")} | with Jev: any ${on(mixed, "any")}, finalists ${on(mixed, "finalists")}`);
}
for (const host of hosts) {
  const client = new CloudGemma(host, { cap, spent: () => kept.usd, add: (usd) => { kept.usd += usd; } });
  const judge = new LlmHumorJudge(client, 0).pairJudge();
  const leans = (kept.leans[host] ??= {});
  const queue = pairs.filter((p) => leans[key(p)] === undefined);
  const asked = queue.length, before = kept.usd, started = Date.now();
  const failures: string[] = [];
  await Promise.all(Array.from({ length: atOnce }, async () => {
    for (let p = queue.shift(); p && failures.length < 10; p = queue.shift()) {
      try {
        const [a, b] = [jokes[p.a]!.text, jokes[p.b]!.text];
        const [there, back] = await Promise.all([judge.lean!(a, b), judge.lean!(b, a)]);
        leans[key(p)] = there - back;
      } catch (error) { failures.push(String(error)); }
    }
  }));
  writeFileSync(file, JSON.stringify(kept));
  const seconds = (Date.now() - started) / 1000;
  const done = pairs.filter((p) => leans[key(p)] !== undefined);
  const times = client.times.sort((x, y) => x - y);
  console.log(`\n${host}: ${done.length} of ${pairs.length} pairs; ${asked} asked in ${seconds.toFixed(0)} s (${(asked / seconds).toFixed(1)} a second, middle call ${(times[times.length >> 1] ?? 0).toFixed(0)} ms), $${(kept.usd - before).toFixed(4)}`);
  for (const [problem, n] of client.problems) console.log(`  ${n} × ${problem}`);
  if (failures.length) console.log(`  ${failures.length} pairs failed, for example: ${failures[0]}`);
  if (done.length < 2) continue;
  const cloud = done.map((p) => leans[key(p)]!), home = done.map((p) => p.gemma);
  show(host, done, cloud);
  show("MacBook Pro, same pairs", done, home);
  const gain = done.map((p, i) => hit(cloud[i]!, p) - hit(home[i]!, p));
  console.log(`Same pick as the MacBook Pro: ${percent(cloud.map((v, i) => Number(v > 0 === home[i]! > 0)))}. Cloud minus MacBook Pro: ${(100 * mean(gain)).toFixed(1)} ± ${(196 * Math.sqrt(mean(gain.map((g) => (g - mean(gain)) ** 2)) / gain.length)).toFixed(1)} points.`);
}
console.log(`\nSpent on this test so far: $${kept.usd.toFixed(4)}.`);
