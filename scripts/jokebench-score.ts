// JokeBench: scores the jokes from jokebench-write.ts with Jev's full rater (one joke at a time, eight questions, weights fitted
// to people's ratings), then works out the first-round points of models added since version 1 was frozen. Jev never sees who wrote a joke. A missing joke gets the lowest score of any joke.
// About $0.0015 per 100 jokes until 2027-01-01, then double. Scores are kept, so only new jokes are paid for.
// Usage: npx tsx --env-file=.env.local scripts/jokebench-score.ts --usd 0.10
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { fromRoot } from "../apps/generator/src/setup.ts";
import { BENCH_DB, frozen } from "./jokebench-lib.ts";

const cap = Number(parseArgs({ options: { usd: { type: "string" } } }).values.usd);
if (!(cap > 0 && cap <= 5)) throw new Error("Give --usd, up to 5, for everything the scoring ever spends.");
const PRICE = (Date.now() < Date.UTC(2027, 0, 1) ? 0.021 : 0.042) / 1e6;
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;

// The questions and the fitting are taken from rate-jokes.ts, so that the two cannot drift apart.
const source = readFileSync(fromRoot("scripts/rate-jokes.ts"), "utf8");
const cut = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to));
const plain = (code: string) => code.replace(/: string\b/g, "").replace(/\.\.\.criteria\[\]/g, "...criteria");
const QUESTIONS = Function(`${plain(cut("const yes =", "const SHORT") + cut("const DATA =", "// ---- Weights"))}; return FULL;`)() as Record<string, object>;
function fit(rows: number[][], y: number[]): (row: number[]) => number {
  const k = rows[0]!.length;
  const m = Array.from({ length: k }, (_, c) => mean(rows.map((r) => r[c]!)));
  const sd = m.map((a, c) => Math.sqrt(mean(rows.map((r) => (r[c]! - a) ** 2))) || 1);
  const z = (r: number[]) => r.map((v, c) => (v - m[c]!) / sd[c]!);
  const Z = rows.map(z), base = mean(y);
  const A = m.map((_, i) => [...m.map((_, j) => Z.reduce((s, r) => s + r[i]! * r[j]!, 0) + (i === j ? 10 : 0)), Z.reduce((s, r, n) => s + r[i]! * (y[n]! - base), 0)]);
  for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) if (i !== j) {
    const f = A[j]![i]! / A[i]![i]!;
    for (let c = i; c <= k; c++) A[j]![c]! -= f * A[i]![c]!;
  }
  const w = A.map((r, i) => r[k]! / r[i]!);
  return (row) => z(row).reduce((s, v, c) => s + v * w[c]!, base);
}
const test = JSON.parse(readFileSync(fromRoot("data/local/hahackathon/rater-packed.json"), "utf8")) as { ratings: number[]; fullPeople: number[][] };
const toScore = fit(test.fullPeople, test.ratings);

const db = new DatabaseSync(BENCH_DB, { timeout: 30_000 });
db.exec("CREATE TABLE IF NOT EXISTS scores (model TEXT NOT NULL, n INTEGER NOT NULL, judge TEXT NOT NULL, score REAL NOT NULL, usd REAL NOT NULL, PRIMARY KEY (model, n, judge))");
let spent = db.prepare("SELECT COALESCE(SUM(usd), 0) AS n FROM scores").get()!.n as number;
const before = spent;
const left = db.prepare("SELECT model, n, text FROM jokes j WHERE text IS NOT NULL AND NOT EXISTS (SELECT 1 FROM scores s WHERE s.model = j.model AND s.n = j.n AND s.judge = 'jev-full')").all() as { model: string; n: number; text: string }[];
const save = db.prepare("INSERT INTO scores VALUES (?, ?, 'jev-full', ?, ?)");
let stopped = "";
await Promise.all(Array.from({ length: 16 }, async () => {
  for (let j = left.shift(); j && !stopped; j = left.shift()) for (let attempt = 1; ; attempt++) {
    // Room for the requests already on their way.
    if (spent + 16 * 1000 * PRICE > cap) { stopped = `the $${cap} cap`; break; }
    const response = await fetch("https://api.typesafe.ai/v1/systemone", {
      method: "POST", headers: { authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "content-type": "application/json" }, signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({ model: "jev-1.16.0", state: { joke: j.text }, questions: QUESTIONS }),
    }).catch(() => null);
    if (response?.ok) {
      const body = (await response.json()) as { answers: Record<string, { score?: number; noul?: number }>; usage: { input_tokens: number } };
      const usd = body.usage.input_tokens * PRICE;
      spent += usd;
      save.run(j.model, j.n, toScore(Object.keys(QUESTIONS).map((q) => (body.answers[q]!.score ?? body.answers[q]!.noul)!)), usd);
      break;
    }
    if (attempt === 5 || (response && response.status !== 429 && response.status < 500)) { stopped ||= `Jev: HTTP ${response?.status ?? "no answer"}`; break; }
    await new Promise((done) => setTimeout(done, attempt * 2000));
  }
}));
console.log(`$${(spent - before).toFixed(3)} spent now, $${spent.toFixed(3)} in all.${stopped ? ` Stopped: ${stopped}.` : ""}`);

// ---- Originality, once jokebench-similar.py and jokebench-original.ts have been run ----
// A joke is repeated if it is a known joke, or if version 1's models from at least two other companies wrote the same one. The points of a
// model are its jokes, out of 100, that are both original and funnier than version 1's middle joke.
const hasPairs = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('similar', 'pairs')").get()!.n === 2;
const repeats = new Map((hasPairs ? db.prepare(`SELECT j.model || ' ' || j.n AS joke, MAX(s.kind = 'known') AS known, COUNT(DISTINCT CASE WHEN s.kind = 'model' THEN s.other END) AS makers
  FROM similar s JOIN jokes j ON j.model = s.model AND j.n = s.n JOIN pairs p ON p.a = min(j.text, s.text) AND p.b = max(j.text, s.text)
  WHERE p.jev >= 0.5 OR p.jev10 >= 0.8 OR p.opus >= 6 GROUP BY 1`).all() as { joke: string; known: number; makers: number }[] : []).map((r) => [r.joke, r]));

// Version 1 is frozen: its models keep what they had, and new ones are measured against its middle joke.
const v1 = frozen();
if (!v1) throw new Error("data/benchmarks/jokebench-v1.json is missing.");
const old = new Set(v1.models.map((m) => m.model));
const rows = (db.prepare("SELECT j.model, j.n, j.text, j.problem, s.score FROM jokes j LEFT JOIN scores s ON s.model = j.model AND s.n = j.n AND s.judge = 'jev-full'").all() as { model: string; n: number; text: string | null; problem: string | null; score: number | null }[])
  .filter((r) => !old.has(r.model)).map((r) => { const same = repeats.get(`${r.model} ${r.n}`); return { ...r, known: Boolean(same?.known), repeated: Boolean(same && (same.known || same.makers >= 2)) }; });
db.exec("CREATE TABLE IF NOT EXISTS searched (model TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS newcomers (model TEXT PRIMARY KEY, points REAL NOT NULL, mean REAL NOT NULL, plays INTEGER NOT NULL, wins REAL)");
const isSearched = db.prepare("SELECT 1 FROM searched WHERE model = ?");
const unread = db.prepare(`SELECT COUNT(*) AS n FROM similar s JOIN jokes j ON j.model = s.model AND j.n = s.n LEFT JOIN pairs p ON p.a = min(j.text, s.text) AND p.b = max(j.text, s.text)
  WHERE s.model = ? AND (p.a IS NULL OR (p.jev IS NULL AND p.jev10 IS NULL) OR (((p.jev >= 0.1 AND p.jev < 0.5) OR (p.jev10 >= 0.1 AND p.jev10 < 0.8)) AND p.opus IS NULL))`);
const models = [...new Set(rows.map((r) => r.model))];
if (models.length === 0) console.log("No new models.");
for (const model of models) {
  const mine = rows.filter((r) => r.model === model), asked = v1.subjects.length;
  if (mine.length !== asked || mine.some((r) => r.text !== null && r.score === null)) { console.log(`${model}: not finished (${mine.length} of ${asked} jokes, ${mine.filter((r) => r.score !== null).length} scored).`); continue; }
  if (!isSearched.get(model)) { console.log(`${model}: scored. Next, jokebench-similar.py and jokebench-original.ts, then this again.`); continue; }
  const waiting = unread.get(model)!.n as number;
  if (waiting > 0) { console.log(`${model}: ${waiting} possible repeats still to read with jokebench-original.ts.`); continue; }
  const m = mean(mine.map((r) => r.score ?? v1.lowest));
  const points = Math.round((100 * mine.filter((r) => r.score !== null && r.score > v1.middle && !r.repeated && !r.problem).length) / asked);
  const plays = points > v1.bar.points || (points === v1.bar.points && m >= v1.bar.mean);
  db.exec("BEGIN IMMEDIATE");
  db.prepare("DELETE FROM lost_jokes WHERE model = ?").run(model);
  for (const r of mine) if (r.repeated || r.problem) db.prepare("INSERT INTO lost_jokes VALUES (?, ?, ?)").run(model, r.n, r.problem ?? "repeated");
  db.prepare("INSERT INTO newcomers VALUES (?, ?, ?, ?, NULL) ON CONFLICT DO UPDATE SET points = excluded.points, mean = excluded.mean, plays = excluded.plays").run(model, points, m, Number(plays));
  db.exec("COMMIT");
  console.log(`${model}: ${points} points, funny ${m.toFixed(2)}, ${mine.filter((r) => r.repeated).length} repeated. ${plays ? "It goes on to the head-to-heads: jokebench-challenge.ts --judge." : `Version 1 asks for ${v1.bar.points}, so it stays in the first round.`}`);
}
