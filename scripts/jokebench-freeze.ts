// JokeBench: froze version 1 on 2026-12-28, in data/benchmarks/jokebench-v1.json. That file holds everything a score depends on: the 219 models'
// jokes, which of them lose unseen, the middle joke's score, the 50 opponents and what each of them scored. New models are measured
// against the file (jokebench-challenge.ts), so adding one cannot change another's score. It never overwrites a frozen version.
// Usage: npx tsx --env-file=.env.local scripts/jokebench-freeze.ts
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { BENCH_DB, chooseShown, JUDGE, namer, outcome, V1_FILE, type Candidate, type Frozen } from "./jokebench-lib.ts";

if (existsSync(V1_FILE)) throw new Error("Version 1 is already frozen.");
const db = new DatabaseSync(BENCH_DB, { timeout: 30_000 });
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
const subjects = (db.prepare("SELECT subject FROM subjects ORDER BY n").all() as { subject: string }[]).map((r) => r.subject);
const standings = db.prepare("SELECT model, points FROM standings ORDER BY place").all() as { model: string; points: number }[];
const jokes = db.prepare("SELECT j.model, j.n, j.text, s.score FROM jokes j LEFT JOIN scores s ON s.model = j.model AND s.n = j.n AND s.judge = 'jev-full' ORDER BY j.model, j.n").all() as { model: string; n: number; text: string | null; score: number | null }[];
const lost = new Map((db.prepare("SELECT model || ' ' || n AS joke, why FROM lost_jokes").all() as { joke: string; why: string }[]).map((r) => [r.joke, r.why]));

// As in jokebench-score.ts.
const scored = jokes.flatMap((j) => j.score ?? []).sort((a, b) => a - b);
const middle = scored[Math.floor(scored.length / 2)]!, lowest = scored[0]!;

const duels = db.prepare("SELECT d.n, d.a, d.b, v.winner FROM duels d LEFT JOIN duel_votes v ON v.duel = d.id AND v.judge = ? WHERE d.board = 'top50' ORDER BY d.id").all(JUDGE) as { n: number; a: string; b: string; winner: "a" | "b" | null }[];
const results = new Map<string, number[]>(), jokeWins = new Map<string, number>();
for (const d of duels) {
  const won = outcome({ lost: lost.has(`${d.a} ${d.n}`) }, { lost: lost.has(`${d.b} ${d.n}`) }, d.winner ?? undefined);
  if (!won) continue;
  results.set(d.a, [...(results.get(d.a) ?? []), won.a]);
  results.set(d.b, [...(results.get(d.b) ?? []), won.b]);
  // Only wins against a joke the judge saw say something about how funny this one is.
  if (d.winner) { const joke = `${d.winner === "a" ? d.a : d.b} ${d.n}`; jokeWins.set(joke, (jokeWins.get(joke) ?? 0) + 1); }
}
const top = standings.slice(0, results.size);
if (results.size !== 50 || top.some((s) => !results.has(s.model))) throw new Error("The opponents are not the first 50 of the first round.");
const last = top.at(-1)!;
const candidates = new Map(top.map(({ model }) => [model, jokes.flatMap((j): Candidate[] => (j.model === model && j.text !== null && j.score !== null && !lost.has(`${model} ${j.n}`)
  ? [{ subject: subjects[j.n - 1]!, text: j.text, wins: jokeWins.get(`${model} ${j.n}`) ?? 0, score: j.score }] : []))]));
const shown = await chooseShown(db, candidates), named = await namer();
const v1: Frozen = {
  version: 1, date: new Date(db.prepare("SELECT MAX(at) AS at FROM calls").get()!.at as string).toLocaleDateString("en-CA"), judge: JUDGE, middle, lowest,
  bar: { points: last.points, mean: mean(jokes.filter((j) => j.model === last.model).map((j) => j.score ?? lowest)) },
  subjects,
  models: standings.map(({ model, points }) => {
    const mine = jokes.filter((j) => j.model === model);
    if (mine.length !== subjects.length || mine.some((j, i) => j.n !== i + 1)) throw new Error(`${model} does not have one row a subject.`);
    const x = results.get(model);
    return { model, ...named(model), points, ...(x && { wins: mean(x), shown: shown.get(model)! }), lost: Object.fromEntries(mine.flatMap((j) => { const why = lost.get(`${model} ${j.n}`); return why ? [[j.n, why]] : []; })), jokes: mine.map((j) => j.text) };
  }),
};
writeFileSync(V1_FILE, `${JSON.stringify({ ...v1, models: 0 }).slice(0, -2)}[\n${v1.models.map((m) => JSON.stringify(m)).join(",\n")}\n]}\n`, { flag: "wx" });
chmodSync(V1_FILE, 0o444);
console.log(`Frozen: ${v1.models.length} models, ${results.size} opponents. The middle joke scores ${middle.toFixed(3)}; a new model needs ${last.points.toFixed(0)} points to play.`);
