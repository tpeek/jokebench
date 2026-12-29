// Puts the jokes Jev rated highest (rate-jokes.ts) in order by having gemma4:26b compare them in pairs, both ways round.
// Every joke in the shortlist meets a few others; then the better half meets more, and so on, so the most time goes to the top.
// A joke's place comes from Jev's rating plus how it did against the others, weighted equally, as tested in check-panel.ts.
// Every comparison is saved at once and the list is rewritten every few minutes, so it can be stopped and run again at any time.
// Usage: npx tsx scripts/rank-jokes.ts [--shortlist 3000] [--max-pairs N] [--at-once 1] [--list data/local/top-jokes.md]
// --below N gives only the jokes below Jev's top N their first comparisons, then stops: for a second computer, while another
// run works on the top N. Give it its own --list, and run once more without --below afterwards to bring the two together.
// --list-only compares nothing new: it rewrites the list, and saves the best 500 ids (--keep N for more) beside it (.json) for the website.
// Paid, on OpenRouter: npx tsx --env-file=.env.local scripts/rank-jokes.ts --cloud io-net --usd 1 --at-once 32 ...
// --usd covers everything these cloud runs have ever spent. Run check-cloud-gemma.ts on a host before using it here.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { LlmHumorJudge } from "@omj/evaluation";
import { OllamaClient } from "@omj/generation";
import { loadConfig } from "../apps/generator/src/config.ts";
import { fromRoot } from "../apps/generator/src/setup.ts";
import { CloudGemma, OverCap } from "./cloud-gemma.ts";

const { values } = parseArgs({ options: {
  shortlist: { type: "string", default: "3000" }, "max-pairs": { type: "string", default: "1000000" }, "at-once": { type: "string", default: "1" },
  "list-only": { type: "boolean" }, keep: { type: "string", default: "500" }, below: { type: "string" }, cloud: { type: "string" }, usd: { type: "string" },
  list: { type: "string", default: "data/local/top-jokes.md" }, database: { type: "string", default: "data/local/bulk.sqlite" }, ratings: { type: "string", default: "data/local/ratings.sqlite" },
} });
const [size, maxPairs, atOnce] = [Number(values.shortlist), Number(values["max-pairs"]), Number(values["at-once"])];
if (![size, maxPairs, atOnce].every((n) => Number.isInteger(n) && n > 0)) throw new Error("--shortlist, --max-pairs and --at-once must be whole numbers above 0.");
/** Share of the shortlist still in, and how many comparisons each of those jokes should have had by the end of the round. */
const ROUNDS = [[1, 4], [1 / 2, 8], [1 / 4, 16], [1 / 8, 32], [1 / 16, 64], [1 / 32, 80]] as const;

const { humor } = loadConfig(fromRoot("config/home.json"));
if (humor?.provider !== "ollama") throw new Error("config/home.json has no Ollama judge.");
const home = new LlmHumorJudge(new OllamaClient(humor)).pairJudge();
const cap = Number(values.usd);
if (values.cloud && !(cap > 0 && cap <= 5)) throw new Error("--cloud needs --usd, up to 5.");

// ---- The shortlist: Jev's best, leaving out any joke that mostly repeats the words of a better one ----
interface Joke { id: number; text: string; model: string; jev: number; gemma: number; met: Set<number> }
const db = new DatabaseSync(fromRoot(values.ratings), { timeout: 30_000 });
db.exec("CREATE TABLE IF NOT EXISTS pairs (a INTEGER NOT NULL, b INTEGER NOT NULL, judge TEXT NOT NULL, lean REAL NOT NULL, PRIMARY KEY (a, b, judge)) WITHOUT ROWID");
db.exec("CREATE TABLE IF NOT EXISTS cloud_spend (day TEXT PRIMARY KEY, usd REAL NOT NULL)");
let spent = db.prepare("SELECT COALESCE(SUM(usd), 0) AS n FROM cloud_spend").get()!.n as number;
const addSpend = db.prepare("INSERT INTO cloud_spend VALUES (?, ?) ON CONFLICT DO UPDATE SET usd = usd + excluded.usd");
const purse = { cap, spent: () => spent, add: (usd: number) => { spent += usd; addSpend.run(new Date().toISOString().slice(0, 10), usd); } };
const cloud = values.cloud ? new CloudGemma(values.cloud, purse) : undefined;
const judge = cloud ? new LlmHumorJudge(cloud, 0).pairJudge() : home;
const source = new DatabaseSync(fromRoot(values.database), { timeout: 30_000 });
const getJoke = source.prepare("SELECT text, model FROM jokes WHERE id = ? AND status = 'published'");
const COMMON = new Set("a an the and or but if so because i you he she it we they my your his her its our their me him them us to of in on at for with from by as is are was were be been do does did have has had that this what why when how who not no just can could would will said says say asked told get got one".split(" "));
const wordsOf = (text: string) => new Set(text.toLowerCase().replace(/[’']/g, "").split(/[^a-z0-9]+/).filter((w) => w && !COMMON.has(w)));
const shortlist: Joke[] = [];
const withWord = new Map<string, number[]>();
let repeats = 0;
for (const row of db.prepare("SELECT joke_id AS id, score FROM full_ratings ORDER BY score DESC, joke_id").iterate() as Iterable<{ id: number; score: number }>) {
  if (shortlist.length === size) break;
  const found = getJoke.get(row.id) as { text: string; model: string } | undefined;
  if (!found) continue;
  const words = wordsOf(found.text);
  const shared = new Map<number, number>();
  for (const w of words) for (const i of withWord.get(w) ?? []) shared.set(i, (shared.get(i) ?? 0) + 1);
  if ([...shared].some(([i, n]) => n / Math.min(words.size, wordsOf(shortlist[i]!.text).size) >= 0.6)) { repeats++; continue; }
  for (const w of words) withWord.set(w, [...(withWord.get(w) ?? []), shortlist.length]);
  shortlist.push({ ...found, id: row.id, jev: row.score, gemma: 0, met: new Set() });
}
source.close();
if (shortlist.length < 2) throw new Error("No ratings yet: run rate-jokes.ts first.");
const byId = new Map(shortlist.map((j) => [j.id, j]));

// ---- Scores ----
const panel = JSON.parse(readFileSync(fromRoot("data/local/hahackathon/panel-pairs.json"), "utf8")) as { jev: number; gemma: number }[];
const spread = (x: number[]) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
const jevScale = spread(panel.map((p) => p.jev));
// How far each judge's answers spread on the same test pairs, so that answers from different hosts can be mixed.
const scales = new Map([[home.id, spread(panel.map((p) => p.gemma))]]);
const cloudTest = fromRoot("data/local/hahackathon/cloud-gemma.json");
if (existsSync(cloudTest)) for (const [host, leans] of Object.entries((JSON.parse(readFileSync(cloudTest, "utf8")) as { leans: Record<string, Record<string, number>> }).leans)) {
  if (Object.keys(leans).length >= 500) scales.set(new LlmHumorJudge(new CloudGemma(host, purse)).pairJudge().id, spread(Object.values(leans)));
}
if (!scales.has(judge.id)) throw new Error(`Run check-cloud-gemma.ts on ${values.cloud} first.`);
interface Pair { a: Joke; b: Joke; lean: number }
const pairs: Pair[] = [];
const add = (a: Joke, b: Joke, lean: number, by: string) => {
  // One extreme answer should not decide a joke's place.
  pairs.push({ a, b, lean: Math.max(-3, Math.min(3, lean / scales.get(by)!)) });
  a.met.add(b.id);
  b.met.add(a.id);
};
for (const p of db.prepare("SELECT a, b, judge, lean FROM pairs").all() as { a: number; b: number; judge: string; lean: number }[]) {
  const a = byId.get(p.a), b = byId.get(p.b);
  if (a && b && scales.has(p.judge)) add(a, b, p.lean, p.judge);
}
/** Finds strengths whose differences best match the comparisons. Few comparisons pull a joke towards the average. */
function rescore() {
  const games = new Map<Joke, { other: Joke; lean: number }[]>(shortlist.map((j) => [j, []]));
  for (const { a, b, lean } of pairs) { games.get(a)!.push({ other: b, lean }); games.get(b)!.push({ other: a, lean: -lean }); }
  for (let turn = 0; turn < 50; turn++) for (const [j, list] of games) j.gemma = list.reduce((s, g) => s + g.lean + g.other.gemma, 0) / (list.length + 1);
}
const total = (j: Joke) => j.jev / jevScale + j.gemma;
const ranked = () => { rescore(); return [...shortlist].sort((x, y) => total(y) - total(x)); };

function writeList() {
  const writer = (m: string) => (m.includes("haiku") ? "Haiku" : m.includes("qwen") ? "Qwen" : m.includes("llama") ? "Llama" : m);
  const best = ranked().filter((j) => j.met.size > 0);
  const rows = best.slice(0, 100);
  const text = [`# Top ${rows.length} so far`, "", `Updated ${new Date().toLocaleString()}, after ${pairs.length.toLocaleString()} comparisons. Not checked for well-known jokes.`, "",
    ...rows.map((j, i) => `${i + 1}. ${j.text.replace(/\s*\n\s*/g, " / ").replace(/([\\`*_<>[\]])/g, "\\$1")} *(${writer(j.model)}, no. ${j.id}, ${j.met.size} comparisons)*`), ""].join("\n");
  const file = fromRoot(values.list);
  writeFileSync(`${file}.new`, text);
  renameSync(`${file}.new`, file);
  writeFileSync(file.replace(/(\.md)?$/, ".json"), JSON.stringify(best.slice(0, Number(values.keep)).map((j) => j.id)));
}

// ---- Comparing ----
const save = db.prepare("INSERT OR REPLACE INTO pairs VALUES (?, ?, ?, ?)");
let made = 0, stopped = values["list-only"] ? "only the list was asked for" : "";
process.on("SIGINT", () => { stopped = "asked to stop"; });
process.on("SIGTERM", () => { stopped = "asked to stop"; });
let lastAnswer = 0;
async function compare(a: Joke, b: Joke): Promise<boolean> {
  let failedBefore = false;
  const giveUp = Date.now() + 20 * 60_000;
  for (;;) {
    try {
      const there = judge.lean!(a.text, b.text);
      // One at a time at home, where asking for both at once would only make them wait for each other.
      if (!values.cloud) await there;
      const [first, second] = await Promise.all([there, judge.lean!(b.text, a.text)]);
      const lean = first - second;
      save.run(a.id, b.id, judge.id, lean);
      add(a, b, lean, judge.id);
      made++;
      lastAnswer = Date.now();
      return true;
    } catch (error) {
      if (error instanceof OverCap) stopped = error.message;
      if (stopped) return false;
      // Other pairs are being answered, so the trouble is with this one: leave it out.
      if (failedBefore && Date.now() - lastAnswer < 30_000) { a.met.add(b.id); b.met.add(a.id); return true; }
      failedBefore = true;
      if (Date.now() > giveUp) { stopped = `Gemma has not answered for 20 minutes (${String(error).slice(0, 150)})`; return false; }
      console.log(`${new Date().toLocaleTimeString()}  Gemma did not answer; trying again in a minute (${String(error).slice(0, 120)}).`);
      await new Promise((done) => setTimeout(done, 60_000));
    }
  }
}
console.log(`${shortlist.length.toLocaleString()} jokes in the shortlist, ${repeats.toLocaleString()} left out as repeats of better ones, ${pairs.length.toLocaleString()} comparisons already made.`);
const started = Date.now();
const report = () => console.log(`${new Date().toLocaleTimeString()}  ${pairs.length.toLocaleString()} comparisons, ${(made / ((Date.now() - started) / 1000)).toFixed(2)} a second${values.cloud ? `, $${spent.toFixed(3)} spent in all, now ${cloud!.rate.toFixed(0)} requests a second, ${[...cloud!.problems.values()].reduce((x, y) => x + y, 0)} problems` : ""}`);
const timer = setInterval(() => { report(); writeList(); }, (values.cloud ? 1 : 5) * 60_000);
const lower = values.below ? shortlist.slice(Number(values.below)) : undefined;
if (lower && lower.length < 2) throw new Error("--below leaves no jokes: raise --shortlist.");
for (const [share, target] of lower ? ROUNDS.slice(0, 1) : ROUNDS) {
  if (stopped) break;
  const active = lower ?? ranked().slice(0, Math.max(2, Math.round(shortlist.length * share)));
  const goal = Math.min(target, active.length - 1);
  const busy = new Set<Joke>();
  console.log(`${new Date().toLocaleTimeString()}  Round with ${active.length.toLocaleString()} jokes, up to ${goal} comparisons each.`);
  await Promise.all(Array.from({ length: atOnce }, async () => {
    while (!stopped) {
      if (made + busy.size / 2 >= maxPairs) { stopped = `${maxPairs} comparisons made`; break; }
      // The joke with the fewest comparisons meets another with few that it has not met, ties broken at random.
      const order = active.filter((j) => !busy.has(j)).map((j) => ({ j, at: j.met.size + Math.random() })).sort((x, y) => x.at - y.at);
      const a = order[0]?.j;
      if (!a || a.met.size >= goal) break;
      const b = order.find((o) => o.j !== a && !a.met.has(o.j.id))?.j;
      if (!b) break;
      busy.add(a).add(b);
      const ok = await compare(a, b);
      busy.delete(a);
      busy.delete(b);
      if (!ok) break;
    }
  }));
}
clearInterval(timer);
report();
writeList();
db.close();
console.log(`Stopped: ${stopped || "every round is finished"}.`);
