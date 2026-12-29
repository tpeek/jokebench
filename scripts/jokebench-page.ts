// JokeBench: writes the results for the site's JokeBench page to apps/web/public/data/jokebench.json: the frozen version 1 as it is,
// plus the models added since (the steps are in jokebench-challenge.ts).
// Usage: npx tsx --env-file=.env.local scripts/jokebench-page.ts [--out FILE]
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import type { JokeBench } from "@omj/shared";
import { fromRoot } from "../apps/generator/src/setup.ts";
import { BENCH_DB, chooseShown, frozen, namer, opponents, type Candidate } from "./jokebench-lib.ts";

const { values } = parseArgs({ options: { out: { type: "string", default: "apps/web/public/data/jokebench.json" } } });
const v1 = frozen();
if (!v1) throw new Error("data/benchmarks/jokebench-v1.json is missing.");
const db = new DatabaseSync(BENCH_DB, { timeout: 30_000 });
const repeats = (lost: Record<string, string>) => Object.values(lost).filter((why) => why === "repeated").length;
const ranked = opponents(v1).map((m) => ({ maker: m.maker, name: m.name, wins: m.wins!, repeats: repeats(m.lost), jokes: m.shown! }));
const others = v1.models.filter((m) => m.wins === undefined).map((m) => ({ maker: m.maker, name: m.name, points: Math.round(m.points), repeats: repeats(m.lost) }));

// ---- Models added since ----
interface Added { model: string; points: number; plays: number; wins: number | null; at: string | null }
const added = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'newcomers'").get()
  ? (db.prepare("SELECT model, points, plays, wins, (SELECT MAX(at) FROM calls c WHERE c.model = n.model) AS at FROM newcomers n").all() as unknown as Added[]) : [];
let date = v1.date;
if (added.length > 0) {
  const named = await namer();
  const lostOf = (model: string) => Object.fromEntries((db.prepare("SELECT n, why FROM lost_jokes WHERE model = ?").all(model) as { n: number; why: string }[]).map((r) => [r.n, r.why]));
  const played = added.filter((m) => m.plays && m.wins !== null);
  const shown = await chooseShown(db, new Map(played.map(({ model }) => {
    const lost = lostOf(model);
    const won = new Map((db.prepare("SELECT d.n, COUNT(*) AS wins FROM duels d JOIN duel_votes v ON v.duel = d.id WHERE d.board = 'v1:' || ? AND v.judge = ? AND (v.winner = 'a') = (d.a = ?) GROUP BY d.n").all(model, v1.judge, model) as { n: number; wins: number }[]).map((r) => [r.n, r.wins]));
    const jokes = db.prepare("SELECT j.n, j.text, s.score FROM jokes j JOIN scores s ON s.model = j.model AND s.n = j.n AND s.judge = 'jev-full' WHERE j.model = ?").all(model) as { n: number; text: string; score: number }[];
    return [model, jokes.filter((j) => !lost[j.n]).map((j): Candidate => ({ subject: v1.subjects[j.n - 1]!, text: j.text, wins: won.get(j.n) ?? 0, score: j.score }))];
  })));
  for (const m of added) {
    if (m.plays && m.wins === null) { console.log(`${m.model} is left out until its head-to-heads are finished.`); continue; }
    const row = { ...named(m.model), repeats: repeats(lostOf(m.model)) };
    if (m.plays) ranked.push({ ...row, wins: m.wins!, jokes: shown.get(m.model)! });
    else others.push({ ...row, points: Math.round(m.points) });
    const day = m.at && new Date(m.at).toLocaleDateString("en-CA");
    if (day && day > date) date = day;
  }
}
const page: JokeBench = {
  version: v1.version, date, subjects: v1.subjects.length, opponents: opponents(v1).length,
  companies: new Set([...ranked, ...others].map((r) => r.maker)).size,
  ranked: ranked.sort((x, y) => y.wins - x.wins).map((m) => ({ ...m, wins: Math.round(100 * m.wins) })),
  others: others.sort((x, y) => y.points - x.points),
};
writeFileSync(fromRoot(values.out), JSON.stringify(page));
console.log(`${ranked.length} ranked and ${others.length} other models from ${page.companies} companies, ${added.length} of them added since version ${v1.version} was frozen.`);
