// Writes jokes with one model and adds the good, original ones to the collection, in one go:
//   1. writes them   2. drops near-copies   3. drops unsuitable ones (Jev and Haiku)   4. rates them (Jev)
//   5. drops jokes that are already known, already in the collection, or told better in the same batch (Jev, and Opus when unsure)
//   6. adds the rest to data/local/bulk.sqlite, with their ratings, and saves the batch's best 20 to read
// If it stops, run the same command again and it carries on. Each batch has its own folder in data/local/batches.
// Usage: npm run new-jokes -- --model mistralai/mistral-5-flash --jokes 1000 --usd 0.50     a paid model on OpenRouter
//        npm run new-jokes -- --model haiku --jokes 1000 --usd 0.05                         Claude Haiku on your plan
// --usd covers everything billed for this batch: the writing and Jev. Haiku and Opus use your Claude plan: writing and checking
//   with Haiku pauses when the plan is --plan-cap percent full (60), and Opus stops at --opus-usd (1) at API prices.
// --stop-before-adding does everything except step 6. Run again without it to add them.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { ClaudeCliClient } from "@omj/generation";
import { RepeatFinder, secondColumn } from "../apps/generator/src/repeats.ts";
import { fromRoot } from "../apps/generator/src/setup.ts";
import { SAME_JOKE_SCALE, sameJokeRequest } from "./same-joke.ts";

const { values } = parseArgs({ options: {
  model: { type: "string" }, jokes: { type: "string" }, usd: { type: "string" }, "plan-cap": { type: "string", default: "60" }, "opus-usd": { type: "string", default: "1" },
  "stop-before-adding": { type: "boolean" }, database: { type: "string", default: "data/local/bulk.sqlite" }, ratings: { type: "string", default: "data/local/ratings.sqlite" }, batches: { type: "string", default: "data/local/batches" },
} });
const model = values.model ?? "", wanted = Number(values.jokes), cap = Number(values.usd), opusCap = Number(values["opus-usd"]), planCap = Number(values["plan-cap"]);
if (!(model === "haiku" || /^[\w.-]+\/[\w.:-]+$/.test(model))) throw new Error('Give --model: "haiku", or a name from OpenRouter such as mistralai/mistral-5-flash.');
if (!(Number.isInteger(wanted) && wanted >= 10 && wanted <= 200_000)) throw new Error("Give --jokes, from 10 to 200000.");
if (!(cap > 0 && cap <= 10)) throw new Error("Give --usd, the most this batch may cost, up to 10.");
if (!(opusCap >= 0 && opusCap <= 10) || !(planCap >= 1 && planCap <= 98)) throw new Error("--opus-usd goes up to 10 and --plan-cap from 1 to 98.");
for (const key of ["TYPESAFE_API_KEY", ...(model === "haiku" ? [] : ["OPENROUTER_API_KEY"])]) if (!process.env[key]) throw new Error(`${key} is missing. Save it with: npm run save-key -- ${key}`);
const KNOWN = fromRoot("data/local/known/short-jokes/shortjokes.csv");
if (!existsSync(KNOWN)) throw new Error("The list of known jokes is missing: data/local/known/short-jokes/shortjokes.csv.");

// ---- The batch: a folder, and a note of the steps that are finished ----
interface Batch { model: string; jokes: number; done: string[]; firstId?: number; lastId?: number }
const all = fromRoot(values.batches), slug = model.replace(/[^a-z0-9.]+/gi, "-");
mkdirSync(all, { recursive: true });
const read = (name: string) => JSON.parse(readFileSync(join(all, name, "batch.json"), "utf8")) as Batch;
const mine = readdirSync(all).filter((name) => existsSync(join(all, name, "batch.json")) && read(name).model === model);
let name = mine.find((n) => !read(n).done.includes("add"));
if (name && read(name).jokes !== wanted) throw new Error(`An earlier batch of ${read(name).jokes} jokes by ${model} is not finished. Run it again with --jokes ${read(name).jokes}, or delete data/local/batches/${name}.`);
if (!name) {
  name = `${slug}-${mine.length + 1}`;
  mkdirSync(join(all, name));
  writeFileSync(join(all, name, "batch.json"), JSON.stringify({ model, jokes: wanted, done: [] } satisfies Batch));
}
const folder = join(all, name), batch = read(name);
const file = (n: string) => join(folder, n);
const raw = file("written.sqlite"), unique = file("unique.sqlite"), verdicts = file("verdicts.sqlite"), ratings = file("ratings.sqlite");
const note = () => writeFileSync(file("batch.json"), JSON.stringify(batch));
const open = (path: string, readOnly = false) => new DatabaseSync(path, { timeout: 30_000, readOnly });
const one = (path: string, sql: string): number => {
  if (!existsSync(path)) return 0;
  const db = open(path, true);
  try { return Number(Object.values(db.prepare(sql).get()!)[0] ?? 0); } catch (error) { if (/no such table/.test(String(error))) return 0; throw error; } finally { db.close(); }
};
/** Everything billed for this batch so far. */
const spent = () => one(raw, "SELECT SUM(usd) FROM spend WHERE provider = 'openrouter'") + one(verdicts, "SELECT SUM(usd) FROM spend WHERE provider = 'jev'") + one(ratings, "SELECT SUM(usd) FROM spend") + one(unique, "SELECT SUM(usd) FROM same_spend WHERE judge = 'jev'");
/** What the next step may spend in all, given what that step has spent before. */
const allowance = (before: number) => Math.max(0.0001, Math.min(5, cap - spent() + before)).toFixed(5);
function script(path: string, ...args: string[]) {
  const { status } = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", fromRoot(path), ...args], { cwd: fromRoot("."), stdio: "inherit" });
  if (status !== 0) throw new Error(`${path} did not finish. Fix what it says above, then run the same command again.`);
}
async function step(id: string, title: string, work: () => void | Promise<void>) {
  if (batch.done.includes(id)) return;
  console.log(`\n== ${title}`);
  await work();
  batch.done.push(id);
  note();
}

// ---- 1 to 4 ----
await step("write", `Writing ${wanted.toLocaleString()} jokes with ${model}`, () => {
  // A fifth is kept back for Jev, which needs far less.
  const how = model === "haiku" ? ["--claude", "--five-hour-cap", String(planCap), "--weekly-cap", String(planCap)] : ["--openrouter", model, "--openrouter-usd", String(cap * 0.8), "--openrouter-jokes", String(wanted)];
  script("scripts/bulk.ts", "--no-local", ...how, "--count", String(wanted), "--give-up-after", "10", "--database", raw);
  if (one(raw, "SELECT COUNT(*) FROM jokes") === 0) throw new Error("No jokes were written.");
});
const written = one(raw, "SELECT COUNT(*) FROM jokes");
await step("copies", "Leaving out near-copies", () => {
  rmSync(unique, { force: true });
  script("scripts/remove-near-copies.ts", "--spares", raw, "--out", unique, fromRoot(values.database));
});
await step("suitable", "Checking that they suit all ages", () => {
  script("scripts/jev-screen.ts", "--database", unique, "--verdicts", verdicts, "--usd", allowance(one(verdicts, "SELECT SUM(usd) FROM spend WHERE provider = 'jev'")));
  script("scripts/family-check.ts", "--checker", "haiku", "--five-hour-cap", String(planCap), "--weekly-cap", String(planCap), "--database", unique, "--verdicts", verdicts);
  // This refuses to go on unless both have read every joke.
  script("scripts/jokebench-spares.ts", "--mark", unique, "--verdicts", verdicts);
});
const distinct = one(unique, "SELECT COUNT(*) FROM jokes"), unsuitable = one(unique, "SELECT COUNT(*) FROM jokes WHERE moderation_status = 'unsafe'");
if (distinct === unsuitable) throw new Error("None of the jokes are left.");
await step("rate", "Rating them", () => {
  const n = distinct - unsuitable;
  script("scripts/rate-jokes.ts", "--database", unique, "--ratings", ratings, "--jokes", String(n), "--finalists", String(Math.ceil(n / 5)), "--usd", allowance(one(ratings, "SELECT SUM(usd) FROM spend")));
});

// ---- 5. Repeats ----
interface Joke { id: number; text: string; score: number }
const KNOWN_LEAST = 0.45, OURS_LEAST = 0.5;
await step("find", "Looking for the same jokes elsewhere", () => {
  const db = open(unique);
  db.prepare("ATTACH ? AS r").run(ratings);
  // Best first, so that of two jokes in the batch the better one stays.
  const jokes = db.prepare("SELECT j.id, j.text, s.score FROM jokes j JOIN r.short_ratings s ON s.joke_id = j.id LEFT JOIN r.full_ratings f ON f.joke_id = j.id WHERE j.status = 'published' ORDER BY f.score IS NULL, f.score DESC, s.score DESC, j.id").all() as unknown as Joke[];
  const finder = new RepeatFinder(jokes.map((j) => j.text)), known = [...secondColumn(readFileSync(KNOWN, "utf8"))];
  const collection = open(fromRoot(values.database), true);
  const ours = function* (every: number) {
    for (const r of collection.prepare("SELECT id, text FROM jokes WHERE id % ? = 0").iterate(every) as Iterable<{ id: number; text: string }>) yield { key: String(r.id), text: r.text };
  };
  for (const text of known) finder.learn(text);
  // About as many of our own, so that our favorite subjects do not count as rare.
  for (const { text } of ours(4)) finder.learn(text);
  db.exec(`CREATE TABLE IF NOT EXISTS same (joke_id INTEGER NOT NULL, kind TEXT NOT NULL, other TEXT NOT NULL, words REAL NOT NULL, jev REAL, opus REAL, PRIMARY KEY (joke_id, kind, other));
    CREATE TABLE IF NOT EXISTS same_spend (judge TEXT PRIMARY KEY, usd REAL NOT NULL); DELETE FROM same;`);
  const save = db.prepare("INSERT OR IGNORE INTO same (joke_id, kind, other, words) VALUES (?, ?, ?, ?)");
  const found = {
    known: finder.search(known.map((text, i) => ({ key: String(i), text })), { keep: 3, least: KNOWN_LEAST }),
    collection: finder.search(ours(1), { keep: 3, least: OURS_LEAST }),
    batch: finder.search(jokes.map((j, i) => ({ key: String(i), text: j.text })), { keep: 2, least: OURS_LEAST, allowed: (joke, key) => Number(key) < joke }),
  };
  db.exec("BEGIN");
  for (const [kind, matches] of Object.entries(found)) for (const m of matches) save.run(jokes[m.joke]!.id, kind, m.text, m.score);
  db.exec("COMMIT");
  console.log(`Pairs to compare: ${found.known.length} with known jokes, ${found.collection.length} with the collection, ${found.batch.length} within the batch.`);
  collection.close();
  db.close();
});

const PRICE = (Date.now() < Date.UTC(2027, 0, 1) ? 0.021 : 0.042) / 1e6;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
// The cutoffs for ten pairs a request come from jokebench-original.ts. Only known jokes get a second opinion: for our own, a half is enough.
const UNSURE = "kind = 'known' AND jev >= 0.1 AND jev < 0.8";
await step("compare", "Deciding which are the same joke", async () => {
  const db = open(unique);
  const pay = db.prepare("INSERT INTO same_spend VALUES (?, ?) ON CONFLICT DO UPDATE SET usd = usd + excluded.usd");
  type Pair = { row: number; a: string; b: string };
  const pairs = (where: string) => db.prepare(`SELECT s.rowid AS row, s.other AS a, j.text AS b FROM same s JOIN jokes j ON j.id = s.joke_id WHERE ${where}`).all() as unknown as Pair[];
  const split = (list: Pair[], size: number) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
  let problem = "", reserved = 0;
  const saveJev = db.prepare("UPDATE same SET jev = ? WHERE rowid = ?"), requests = split(pairs("s.jev IS NULL"), 10), already = spent();
  let now = 0;
  await Promise.all(Array.from({ length: 16 }, async () => {
    for (let part = requests.shift(); part && !problem; part = requests.shift()) for (let attempt = 1; !problem; attempt++) {
      const worst = 2000 * PRICE;
      if (already + now + reserved + worst > cap) { problem = `the $${cap} cap`; break; }
      reserved += worst;
      const response = await fetch("https://api.typesafe.ai/v1/systemone", {
        method: "POST", headers: { authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "content-type": "application/json" }, signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({ model: "jev-1.16.0", ...sameJokeRequest(part) }),
      }).catch(() => null);
      const body = response?.ok ? ((await response.json().catch(() => null)) as { answers: Record<string, { noul?: number }>; usage: { input_tokens: number } } | null) : null;
      reserved -= worst;
      // Without an answer it may still have been billed.
      const usd = body ? body.usage.input_tokens * PRICE : !response || response.ok ? worst : 0;
      if (usd) { now += usd; pay.run("jev", usd); }
      const scores = body && part.map((_, i) => body.answers[`p${i + 1}`]?.noul);
      if (scores?.every((s) => typeof s === "number")) { part.forEach((p, i) => saveJev.run(scores[i]!, p.row)); break; }
      if (attempt === 5 || (response && !response.ok && response.status !== 429 && response.status < 500)) { problem = `Jev: HTTP ${response?.status ?? "no answer"}`; break; }
      await pause(attempt * 2000);
    }
  }));
  if (problem) { db.close(); throw new Error(`Stopped: ${problem}. Run the same command again to carry on${problem.includes("cap") ? ", with a higher --usd" : ""}.`); }

  const calls = split(pairs(`s.opus IS NULL AND ${UNSURE}`), 25), saveOpus = db.prepare("UPDATE same SET opus = ? WHERE rowid = ?");
  const opus = new ClaudeCliClient({ model: "claude-opus-5-6", maxUsdPerCall: 0.2, effort: "low" });
  let used = Number(db.prepare("SELECT usd FROM same_spend WHERE judge = 'opus'").get()?.usd ?? 0);
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let call = calls.shift(); call && used < opusCap; call = calls.shift()) for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const answer = await opus.chat({ messages: [{ role: "system", content: SAME_JOKE_SCALE }, { role: "user", content: JSON.stringify(call.map((p, i) => ({ pair: i + 1, A: p.a, B: p.b }))) }], temperature: 0, maxTokens: 2000 });
        used += answer.costUsd;
        pay.run("opus", answer.costUsd);
        for (const m of answer.text.matchAll(/^\s*(\d+)\s*:\s*(\d+(?:\.\d+)?)/gm)) {
          const p = call[Number(m[1]) - 1];
          if (p && Number(m[2]) <= 10) saveOpus.run(Number(m[2]), p.row);
        }
        break;
      } catch (error) {
        if (attempt === 3) console.log(`Opus did not answer: ${String(error).slice(0, 150)}`); else await pause(attempt * 5000);
      }
    }
  }));
  const left = pairs(`s.opus IS NULL AND ${UNSURE}`).length;
  if (left) console.log(`${left} pairs are still unsure. Their jokes are left out, to be safe.`);
  db.close();
});

/** Why a joke is not original, or nothing. A pair that is still unsure counts against it. */
const REPEAT = `(SELECT kind FROM same s WHERE s.joke_id = j.id AND (CASE WHEN kind = 'known' THEN jev >= 0.8 OR opus >= 6 OR (jev >= 0.1 AND opus IS NULL) ELSE jev >= 0.5 END) ORDER BY kind = 'known' DESC LIMIT 1)`;
const reasons = (() => {
  const db = open(unique, true);
  const rows = db.prepare(`SELECT ${REPEAT} AS why, COUNT(*) AS n FROM jokes j WHERE j.moderation_status = 'safe' GROUP BY 1`).all() as { why: string | null; n: number }[];
  db.close();
  return new Map(rows.map((r) => [r.why, r.n]));
})();

// ---- 6. The best, and adding ----
const shortlistFrom = one(fromRoot(values.ratings), "SELECT score FROM full_ratings ORDER BY score DESC LIMIT 1 OFFSET 8499");
{
  const db = open(unique, true);
  db.prepare("ATTACH ? AS r").run(ratings);
  const best = db.prepare(`SELECT j.text, f.score FROM jokes j JOIN r.full_ratings f ON f.joke_id = j.id WHERE j.moderation_status = 'safe' AND ${REPEAT} IS NULL ORDER BY f.score DESC, j.id`).all() as { text: string; score: number }[];
  db.close();
  writeFileSync(file("best.md"), [`# Best of ${original()} original jokes by ${model}`, "", ...best.slice(0, 20).map((j, i) => `${i + 1}. ${j.text.replace(/\s*\n\s*/g, " / ").replace(/([\\`*_<>[\]])/g, "\\$1")} *(${j.score.toFixed(2)})*`), ""].join("\n"));
  const strong = best.filter((j) => j.score >= shortlistFrom).length, shown = one(ratings, "SELECT AVG(score) FROM short_ratings");
  console.log(`\n${written} written, ${written - distinct} near-copies, ${unsuitable} unsuitable, ${reasons.get("known") ?? 0} already known, ${reasons.get("collection") ?? 0} already in the collection, ${reasons.get("batch") ?? 0} told better in the same batch.`);
  console.log(`${original()} original jokes left. Average rating of all that were suitable: ${shown.toFixed(2)}.${shortlistFrom ? ` ${strong} are rated high enough to compete for the best list.` : ""}`);
  console.log(`Billed: $${spent().toFixed(4)} of $${cap}. The best 20 are in ${values.batches}/${name}/best.md`);
}
function original() { return reasons.get(null) ?? 0; }

if (values["stop-before-adding"]) console.log("Nothing was added. Run the same command without --stop-before-adding to add them.");
else await step("add", "Adding them to the collection", () => {
  const db = open(fromRoot(values.database));
  db.prepare("ATTACH ? AS n").run(unique);
  const number = (sql: string) => Number(Object.values(db.prepare(sql).get()!)[0] ?? 0);
  db.exec("BEGIN IMMEDIATE");
  try {
    const top = number("SELECT MAX(id) FROM main.jokes"), before = number("SELECT COUNT(*) FROM main.jokes");
    // Ids only ever grow: votes and links point at them.
    db.exec(`INSERT INTO main.jokes (text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at)
      SELECT text, text_hash, category, model, strategy, json_set(prompt_meta, '$.batch', '${name}'), moderation_status, created_at, published_at FROM n.jokes j
      WHERE j.status = 'published' AND j.moderation_status = 'safe' AND ${REPEAT.replace("FROM same", "FROM n.same")} IS NULL AND NOT EXISTS (SELECT 1 FROM main.jokes m WHERE m.text_hash = j.text_hash) ORDER BY j.id`);
    const added = number("SELECT COUNT(*) FROM main.jokes") - before;
    if (number(`SELECT COUNT(*) FROM main.jokes WHERE id > ${top}`) !== added || number("SELECT value FROM main.counters WHERE name = 'published'") !== number("SELECT COUNT(*) FROM main.jokes WHERE status = 'published'")) throw new Error("The counts do not add up, so nothing was added.");
    db.exec("COMMIT");
    if (added) { batch.firstId = top + 1; batch.lastId = top + added; }
    console.log(`${added} added${added ? `, as numbers ${top + 1} to ${top + added}` : ""}. The collection shows ${number("SELECT COUNT(*) FROM main.jokes WHERE status = 'published'").toLocaleString()} jokes.`);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  db.close();
});
// Their ratings go in under their new numbers, so rank-jokes.ts considers them from now on. Doing it twice changes nothing.
if (batch.done.includes("add") && !batch.done.includes("ratings")) {
  const db = open(fromRoot(values.ratings));
  db.prepare("ATTACH ? AS main_jokes").run(fromRoot(values.database));
  db.prepare("ATTACH ? AS n").run(unique);
  db.prepare("ATTACH ? AS r").run(ratings);
  for (const table of ["short_ratings", "full_ratings"]) db.prepare(`INSERT OR IGNORE INTO main.${table} SELECT m.id, s.answers, s.score FROM r.${table} s JOIN n.jokes j ON j.id = s.joke_id JOIN main_jokes.jokes m ON m.text_hash = j.text_hash WHERE json_extract(m.prompt_meta, '$.batch') = ?`).run(name);
  db.close();
  batch.done.push("ratings");
  note();
  console.log("To rank them against the current best: npx tsx scripts/rank-jokes.ts --shortlist 8500 --keep 1000 --list data/local/best-candidates.md, then npx tsx --env-file=.env.local scripts/check-best.ts. To update the website's files: npm run site:million");
}
