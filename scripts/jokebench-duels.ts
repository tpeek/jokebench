// JokeBench, a second judge: compares jokes about the same subject by the top models, two at a time, without saying who wrote them.
// For each subject the models are paired off at random, so each model has one duel a subject. A judge sees every pair twice, sides
// swapped the second time. Also shows Jev's opinion of the same pairs, and whether a judge leans towards its own company's models.
// Judges use the owner's ChatGPT or Claude plan, so they add no bill. Answers are kept; it carries on when run again.
// With --top 50 it ranks the first 50 models of jokebench-score.ts instead: two rounds, each pair seen once (a new opponent says more
// than the same one with sides swapped), and a repeated or broken joke loses without being shown.
// Version 1 is frozen (jokebench-freeze.ts) from the results of --top 50. New models play in jokebench-challenge.ts instead.
// Usage: npx tsx scripts/jokebench-duels.ts [--judge MODEL] [--calls N] [--top 50]    without --judge it only shows the results
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { ClaudeCliClient } from "@omj/generation";
import { Rng } from "@omj/shared";
import { askCodex, BENCH_DB, DUEL_SYSTEM, duelPrompt, readPicks } from "./jokebench-lib.ts";

const { values } = parseArgs({ options: { judge: { type: "string" }, calls: { type: "string", default: "1000" }, top: { type: "string" } } });
// The top 20 by points on 2026-12-28. Fixed, so that every judge sees the same duels.
const TOP_20 = ["openrouter/openai/gpt-5.1", "chatgpt/gpt-6-astra", "chatgpt/gpt-6.2-astra", "openrouter/openai/gpt-5.2", "chatgpt/gpt-6.1-sol", "claude/claude-sonnet-5-5", "claude/claude-opus-5-6", "openrouter/openai/gpt-5-mini",
  "openrouter/mistralai/mistral-5-flash", "chatgpt/gpt-6-sol", "openrouter/amazon/ergo-1.0", "claude/claude-sonnet-5-6", "openrouter/meta/muse-spark-1.2", "chatgpt/gpt-6.2-sol", "chatgpt/gpt-6.1-terra", "chatgpt/gpt-6.3-astra",
  "openrouter/moonshotai/kimi-k3.1-pro", "openrouter/anthropic/claude-opus-5", "openrouter/moonshotai/kimi-k3.2-flash", "openrouter/anthropic/claude-opus-4.5"];
const company = (m: string) => (m.includes("gpt") ? "OpenAI" : m.includes("claude") ? "Anthropic" : "others");
const top = values.top === undefined ? 0 : Number(values.top);
if (top % 2 || top < 0 || !Number.isInteger(top)) throw new Error("--top must be an even number.");
const board = top ? `top${top}` : "";
const passes = top ? [0] : [0, 1];
const db = new DatabaseSync(BENCH_DB, { timeout: 30_000 });
db.exec(`CREATE TABLE IF NOT EXISTS duels (id INTEGER PRIMARY KEY, n INTEGER NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS duel_votes (judge TEXT NOT NULL, duel INTEGER NOT NULL, swapped INTEGER NOT NULL, winner TEXT NOT NULL, PRIMARY KEY (judge, duel, swapped))`);
if (!db.prepare("SELECT 1 FROM pragma_table_info('duels') WHERE name = 'board'").get()) db.exec("ALTER TABLE duels ADD COLUMN board TEXT NOT NULL DEFAULT ''");
if (!db.prepare("SELECT 1 FROM duels WHERE board = ?").get(board)) {
  const rng = new Rng(20261228);
  const chosen = top ? (db.prepare("SELECT model FROM standings ORDER BY place LIMIT ?").all(top) as { model: string }[]).map((r) => r.model) : TOP_20;
  if (top && chosen.length !== top) throw new Error("Run jokebench-score.ts first.");
  const shuffle = <T>(list: readonly T[]): T[] => { const left = [...list], out: T[] = []; while (left.length) { const x = rng.pick(left); left.splice(left.indexOf(x), 1); out.push(x); } return out; };
  const round = () => shuffle(Array.from({ length: 100 }, (_, i) => { const order = shuffle(chosen); return Array.from({ length: order.length / 2 }, (_, k) => [i + 1, order[2 * k]!, order[2 * k + 1]!] as const); }).flat());
  const all = top ? [...round(), ...round()] : round();
  db.exec("BEGIN");
  for (const d of all) db.prepare("INSERT INTO duels (n, a, b, board) VALUES (?, ?, ?, ?)").run(...d, board);
  db.exec("COMMIT");
}
interface Duel { id: number; a: string; b: string; a_text: string; b_text: string; a_score: number; b_score: number; a_lost: number; b_lost: number }
const duels = db.prepare(`SELECT d.id, d.a, d.b, x.text AS a_text, y.text AS b_text, s.score AS a_score, t.score AS b_score, ${top ? "EXISTS (SELECT 1 FROM lost_jokes l WHERE l.model = d.a AND l.n = d.n)" : "0"} AS a_lost, ${top ? "EXISTS (SELECT 1 FROM lost_jokes l WHERE l.model = d.b AND l.n = d.n)" : "0"} AS b_lost FROM duels d
  JOIN jokes x ON x.model = d.a AND x.n = d.n JOIN jokes y ON y.model = d.b AND y.n = d.n LEFT JOIN scores s ON s.model = d.a AND s.n = d.n LEFT JOIN scores t ON t.model = d.b AND t.n = d.n WHERE d.board = ? ORDER BY d.id`).all(board) as unknown as Duel[];

// ---- Asking ----
if (values.judge) {
  const judge = values.judge;
  const client = judge.startsWith("claude") ? new ClaudeCliClient({ model: judge, maxUsdPerCall: 0.15, effort: "low" }) : undefined;
  const voted = db.prepare("SELECT 1 FROM duel_votes WHERE judge = ? AND duel = ? AND swapped = ?");
  const save = db.prepare("INSERT OR REPLACE INTO duel_votes VALUES (?, ?, ?, ?)");
  // The second time round the pairs are in different company too.
  const calls = passes.flatMap((swapped) => {
    const todo = duels.filter((d) => !d.a_lost && !d.b_lost && !voted.get(judge, d.id, swapped));
    if (swapped) todo.sort((p, q) => (Math.imul(p.id, 2654435761) >>> 0) - (Math.imul(q.id, 2654435761) >>> 0));
    return Array.from({ length: Math.ceil(todo.length / 10) }, (_, i) => ({ swapped, list: todo.slice(i * 10, i * 10 + 10) }));
  }).slice(0, Number(values.calls));
  let stopped = "", unread = 0;
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let call = calls.shift(); call && !stopped; call = calls.shift()) {
      const { swapped, list } = call;
      const prompt = duelPrompt(list.map((d) => (swapped ? [d.b_text, d.a_text] : [d.a_text, d.b_text])));
      for (let attempt = 1; !stopped; attempt++) {
        try {
          const text = client ? (await client.chat({ messages: [{ role: "system", content: DUEL_SYSTEM }, { role: "user", content: prompt }], temperature: 0, maxTokens: 4000 })).text : await askCodex(judge, prompt);
          const picks = readPicks(text, list.length);
          if (picks) {
            list.forEach((d, i) => save.run(judge, d.id, swapped, (picks[i] === 1) !== Boolean(swapped) ? "a" : "b"));
            break;
          }
          if (attempt === 3) { unread++; break; }
        } catch (error) {
          const why = String(error).slice(0, 250);
          if (/usage limit/i.test(why) || attempt === 3) stopped = why; else await new Promise((done) => setTimeout(done, attempt * 5000));
        }
      }
    }
  }));
  console.log(`${judge}: ${unread} calls could not be read.${stopped ? ` Stopped: ${stopped}` : ""}`);
}

if (top) {
  const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
  for (const { judge } of db.prepare("SELECT DISTINCT judge FROM duel_votes v JOIN duels d ON d.id = v.duel WHERE d.board = ?").all(board) as { judge: string }[]) {
    const votes = new Map((db.prepare("SELECT duel, winner FROM duel_votes WHERE judge = ?").all(judge) as { duel: number; winner: string }[]).map((v) => [v.duel, v.winner]));
    const models = [...new Set(duels.map((d) => d.a))];
    const points = new Map(models.map((m) => [m, [] as number[]])), judged = new Map(models.map((m) => [m, [] as number[]]));
    let missing = 0, first = 0, seen = 0;
    for (const d of duels) {
      const vote = votes.get(d.id), shown = !d.a_lost && !d.b_lost;
      if (shown && !vote) { missing++; continue; }
      const aWins = Number(!d.a_lost && (d.b_lost || vote === "a")), bWins = Number(!d.b_lost && (d.a_lost || vote === "b"));
      points.get(d.a)!.push(aWins); points.get(d.b)!.push(bWins);
      if (shown) { seen++; first += aWins; judged.get(d.a)!.push(aWins); judged.get(d.b)!.push(bWins); }
    }
    console.log(`\n${judge}: ${seen} duels judged, ${missing} still to judge, ${duels.length - seen - missing} settled by a repeated or broken joke; picked the first joke ${(100 * first / seen).toFixed(0)}% of the time.`);
    const old = new Map((db.prepare("SELECT place, model FROM standings").all() as { place: number; model: string }[]).map((r) => [r.model, r.place]));
    const lost = db.prepare("SELECT COUNT(*) AS n FROM lost_jokes WHERE model = ?");
    const order = models.map((m) => ({ m, p: mean(points.get(m)!), n: points.get(m)!.length })).sort((x, y) => y.p - x.p);
    for (const [i, r] of order.entries()) console.log(`${String(i + 1).padStart(2)} ${r.m.padEnd(46)} won ${(100 * r.p).toFixed(0)} ± ${(196 * Math.sqrt((r.p * (1 - r.p)) / r.n)).toFixed(0)}   of those judged ${(100 * mean(judged.get(r.m)!)).toFixed(0)}   repeated or broken ${lost.get(r.m)!.n}   place before ${old.get(r.m)}`);
    for (const c of ["OpenAI", "Anthropic", "others"]) {
      const x = duels.flatMap((d) => { const v = votes.get(d.id); return !v || d.a_lost || d.b_lost || (company(d.a) === c) === (company(d.b) === c) ? [] : [Number((v === "a") === (company(d.a) === c))]; });
      console.log(`${c}: wins ${(100 * mean(x)).toFixed(0)}% of ${x.length} judged duels against other companies`);
    }
  }
  process.exit();
}

// ---- Results: 1 when the judge picked a both times, 0 when b, 0.5 when it changed its mind with the sides ----
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
const judges = new Map<string, Map<number, number>>([["Jev", new Map(duels.map((d) => [d.id, d.a_score === d.b_score ? 0.5 : Number(d.a_score > d.b_score)]))]]);
for (const { judge } of db.prepare("SELECT DISTINCT judge FROM duel_votes v JOIN duels d ON d.id = v.duel WHERE d.board = ''").all() as { judge: string }[]) {
  const votes = db.prepare("SELECT duel, AVG(winner = 'a') AS a, COUNT(*) AS n, SUM(CASE WHEN swapped THEN winner = 'b' ELSE winner = 'a' END) AS first FROM duel_votes WHERE judge = ? AND duel IN (SELECT id FROM duels WHERE board = '') GROUP BY duel").all(judge) as { duel: number; a: number; n: number; first: number }[];
  judges.set(judge, new Map(votes.map((v) => [v.duel, v.a])));
  const both = votes.filter((v) => v.n === 2);
  console.log(`${judge}: ${votes.length} duels, ${both.length} seen both ways, same answer in ${(100 * mean(both.map((v) => Number(v.a !== 0.5)))).toFixed(0)}%; picked the first joke ${(100 * votes.reduce((s, v) => s + v.first, 0) / votes.reduce((s, v) => s + v.n, 0)).toFixed(0)}% of the time.`);
}
const names = [...judges.keys()];
for (const [i, p] of names.entries()) for (const q of names.slice(i + 1)) {
  const x = duels.flatMap((d) => { const u = judges.get(p)!.get(d.id), v = judges.get(q)!.get(d.id); return u === undefined || v === undefined || u === 0.5 || v === 0.5 ? [] : [Number(u === v)]; });
  console.log(`${p} and ${q} pick the same joke in ${(100 * mean(x)).toFixed(0)}% of ${x.length} duels where both have a clear pick.`);
}
console.log("\nHow often each company's jokes win against the other companies':");
for (const c of ["OpenAI", "Anthropic", "others"]) console.log(`${c.padEnd(10)} ${names.map((j) => {
  const x = duels.flatMap((d) => { const v = judges.get(j)!.get(d.id); return v === undefined || (company(d.a) === c) === (company(d.b) === c) ? [] : [company(d.a) === c ? v : 1 - v]; });
  return `${j} ${(100 * mean(x)).toFixed(0)}% ± ${(196 * Math.sqrt(mean(x.map((v) => (v - mean(x)) ** 2)) / x.length)).toFixed(0)} (${x.length})`;
}).join("   ")}`);
const wins = (j: string, m: string) => mean(duels.flatMap((d) => { const v = judges.get(j)!.get(d.id); return v === undefined || (d.a !== m && d.b !== m) ? [] : [d.a === m ? v : 1 - v]; }));
const sortBy = names[1] ?? "Jev";
console.log(`\nDuels won, out of 100 (give or take about 9), by ${sortBy}:`);
for (const m of [...TOP_20].sort((p, q) => wins(sortBy, q) - wins(sortBy, p))) console.log(`${m.padEnd(40)} ${names.map((j) => `${j} ${(100 * wins(j, m)).toFixed(0)}`).join("   ")}`);
