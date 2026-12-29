// Which judge can tell a repeated joke from one that only shares its topic? Compares judges with pairs labelled by hand, blind.
// Usage: npx tsx --env-file=.env.local scripts/check-same-joke.ts PAIRS.json [JUDGE]    [{ "a", "b", "label": 1 same, 0 not, 0.5 borderline }]
// Under a cent of Jev; the Claude models use the owner's plan.
import { readFileSync } from "node:fs";
import { ClaudeCliClient } from "@omj/generation";
import { SAME_JOKE_QUESTION, SAME_JOKE_SCALE } from "./same-joke.ts";

const pairs = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { a: string; b: string; label: number }[];
const claude = (model: string) => async () => {
  const client = new ClaudeCliClient({ model, maxUsdPerCall: 0.2, effort: "low" });
  const scores: number[] = [];
  await Promise.all(Array.from({ length: Math.ceil(pairs.length / 25) }, async (_, c) => {
    const part = pairs.slice(c * 25, (c + 1) * 25);
    const a = await client.chat({ messages: [{ role: "system", content: SAME_JOKE_SCALE }, { role: "user", content: JSON.stringify(part.map((p, i) => ({ pair: i + 1, A: p.a, B: p.b }))) }], temperature: 0, maxTokens: 2000 });
    for (const m of a.text.matchAll(/^\s*(\d+)\s*:\s*(\d+(?:\.\d+)?)/gm)) scores[c * 25 + Number(m[1]) - 1] = Number(m[2]);
  }));
  return scores;
};
const jev = async () => {
  const scores: number[] = [];
  const todo = pairs.map((p, i) => ({ p, i }));
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let t = todo.shift(); t; t = todo.shift()) {
      const response = await fetch("https://api.typesafe.ai/v1/systemone", {
        method: "POST", headers: { authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "content-type": "application/json" }, signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({ model: "jev-1.16.0", state: { joke_a: t.p.a, joke_b: t.p.b }, questions: { same: SAME_JOKE_QUESTION } }),
      });
      if (!response.ok) throw new Error(`Jev: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
      scores[t.i] = 10 * ((await response.json()) as { answers: { same: { noul: number } } }).answers.same.noul;
    }
  }));
  return scores;
};
const only = process.argv[3];
await Promise.all(Object.entries({ haiku: claude("claude-haiku-5-5"), sonnet: claude("claude-sonnet-5-6"), opus: claude("claude-opus-5-6"), jev }).filter(([name]) => !only || name === only).map(async ([name, ask]) => {
  try {
    const s = await ask();
    const count = (label: number, c: number) => pairs.filter((p, i) => p.label === label && s[i]! >= c).length;
    const all = (label: number) => pairs.filter((p) => p.label === label).length;
    console.log([1, 2, 3, 4, 5, 6, 7, 8, 9].map((c) => `${name.padEnd(7)} ${c}+: same ${count(1, c)}/${all(1)}, borderline ${count(0.5, c)}/${all(0.5)}, not the same ${count(0, c)}/${all(0)}`).join("\n"));
    console.log(`${name} wrong at 7: ${pairs.flatMap((p, i) => (p.label === 1 && s[i]! < 7) || (p.label === 0 && s[i]! >= 7) ? [`${i + 1}(${s[i]?.toFixed(0)})`] : []).join(" ")}`);
  } catch (error) { console.log(`${name}: ${String(error).slice(0, 300)}`); }
}));
