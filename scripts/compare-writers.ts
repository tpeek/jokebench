// Has OpenRouter models write 200 jokes about the same subjects, and rates 100 of each with a mix of
// eight Jev answers fitted to people's ratings. Higher is better; a
// typical human joke from that data scores 2.34.
// Usage: npx tsx --env-file=.env.local scripts/compare-writers.ts MODEL [MODEL...]
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ConceptLibrary } from "@omj/prompts";
import { pickSubjects, readJokes, writerRequest } from "../apps/generator/src/bulk.ts";
import { openRouter } from "../apps/generator/src/openrouter.ts";
import { fromRoot } from "../apps/generator/src/setup.ts";

// The questions are defined in check-people.ts, which runs its test when imported, so they are read from its text.
const source = readFileSync(fromRoot("scripts/check-people.ts"), "utf8");
const block = source.slice(source.indexOf("const DATA ="), source.indexOf("async function jev(")).replace(/: string\b/g, "").replace(/\.\.\.criteria\[\]/g, "...criteria");
const QUESTIONS = Function(`${block}; return QUESTIONS;`)() as object;
const BASE = 2.33546;
const MIX: [question: string, mean: number, sd: number, weight: number][] = [
  ["funny", 1.8929, 0.31154, 0.12523], ["laugh", 0.58796, 0.09626, 0.05265], ["joke", 0.89136, 0.16576, 0.01883], ["surprise", 1.04466, 0.33349, 0.00387],
  ["sense", 1.7487, 0.20688, -0.01633], ["wordplay", 1.09234, 0.50978, 0.10945], ["clear", 0.90136, 0.11349, 0.16582], ["relatable", 0.39732, 0.22642, -0.00855],
];

async function rate(joke: string) {
  const response = await fetch("https://api.typesafe.ai/v1/systemone", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-1.16.0", state: { joke }, questions: QUESTIONS }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Jev: HTTP ${response.status}`);
  const { answers } = (await response.json()) as { answers: Record<string, { score?: number; noul?: number }> };
  const score = MIX.reduce((sum, [q, mean, sd, weight]) => sum + (weight * ((answers[q]!.score ?? answers[q]!.noul!) - mean)) / sd, BASE);
  return { score, isJoke: answers.joke!.noul! > 0.5 };
}

async function report(name: string, texts: string[], note: string) {
  const rated: Awaited<ReturnType<typeof rate>>[] = [];
  for (let i = 0; i < texts.length; i += 5) rated.push(...(await Promise.all(texts.slice(i, i + 5).map(rate))));
  const mean = rated.reduce((s, r) => s + r.score, 0) / rated.length;
  const error = Math.sqrt(rated.reduce((s, r) => s + (r.score - mean) ** 2, 0) / rated.length / rated.length);
  const jokes = Math.round((100 * rated.filter((r) => r.isJoke).length) / rated.length);
  return { mean, text: `${mean.toFixed(2)} (give or take ${(2 * error).toFixed(2)})  ${jokes}% jokes  ${name}  ${note}\n${texts.slice(5, 11).map((t) => `      ${t}`).join("\n")}` };
}

const library = ConceptLibrary.load();
async function write(model: string) {
  try {
    const client = await openRouter(model, process.env.OPENROUTER_API_KEY);
    const started = Date.now();
    let usd = 0;
    let tokens = 0;
    const answers = await Promise.all([1000, 1001, 1002, 1003].map(async (seed) => {
      const subjects = pickSubjects(seed, library, 50);
      // Room for models that cannot skip reasoning.
      const answer = await client.chat({ ...writerRequest(subjects), seed, maxTokens: 12_000 });
      usd += answer.costUsd;
      tokens += answer.outputTokens ?? 0;
      return readJokes(answer.text, subjects).map((j) => j.text);
    }));
    const seconds = (Date.now() - started) / 1000;
    const texts = answers.flat();
    const note = `kept ${texts.length}/200, $${((usd / Math.max(1, texts.length)) * 1e6).toFixed(2)} a million, ${(tokens / Math.max(1, texts.length)).toFixed(0)} tokens a joke, ${seconds.toFixed(0)}s`;
    return texts.length === 0 ? { mean: 0, text: `${model}: ${note}` } : await report(model, texts.filter((_, i) => i % 2 === 0), note);
  } catch (error) {
    return { mean: -1, text: `failed ${model}: ${(error as Error).message.slice(0, 300)}` };
  }
}

const db = new DatabaseSync(fromRoot("data/local/bulk.sqlite"), { readOnly: true, timeout: 5_000 });
const haiku = db.prepare("SELECT text FROM jokes WHERE model LIKE 'claude%' ORDER BY random() LIMIT 100").all().map((r) => String(r.text));
const results = await Promise.all([...process.argv.slice(2).map(write), report("Haiku (random saved jokes)", haiku, "")]);
for (const r of results.sort((a, b) => b.mean - a.mean)) console.log(r.text);
