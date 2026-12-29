// Checks whether the best jokes (rank-jokes.ts) are original. A joke fails if it is:
//   listed      the same as one on the downloaded list of known jokes: shared rare words find it, then Jev decides, and Opus if unsure
//   recognized  named by gpt-6.3-astra as a retelling of an existing joke (80+ sure), and Opus agrees that the two are the same
//   repeated    the same joke as a better one in the ranking, even one that was left out, by the same two steps as "listed"
// 30 famous jokes are hidden among them, half of them reworded, to show how many a run like this catches.
// Nothing is deleted or changed: it writes data/local/original-best.json (the ids that pass, best first) and a report beside it (.md).
// Answers are kept in data/local/known/best.sqlite, so it can be stopped and run again, and only new jokes are checked.
// First: npx tsx scripts/rank-jokes.ts --shortlist 11000 --list-only --keep 1000 --list data/local/best-candidates.md
// Usage: npx tsx --env-file=.env.local scripts/check-best.ts [--keep 500] [--usd 0.05] [--opus-usd 2]
// --usd is for Jev, --opus-usd is plan use at API prices, both for all runs together. Astra uses the ChatGPT plan.
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { ClaudeCliClient } from "@omj/generation";
import { leaveOut, RepeatFinder, secondColumn } from "../apps/generator/src/repeats.ts";
import { fromRoot } from "../apps/generator/src/setup.ts";
import { askCodex } from "./jokebench-lib.ts";
import { KNOWN_JOKE_SCHEMA, KNOWN_JOKE_SYSTEM, SAME_JOKE_SCALE, sameJokeRequest } from "./same-joke.ts";

const { values } = parseArgs({ options: { keep: { type: "string", default: "500" }, usd: { type: "string", default: "0.05" }, "opus-usd": { type: "string", default: "2" }, candidates: { type: "string", default: "data/local/best-candidates.json" } } });
const keep = Number(values.keep), cap = Number(values.usd), opusCap = Number(values["opus-usd"]);
if (!(Number.isInteger(keep) && keep > 0) || !(cap > 0 && cap <= 1) || !(opusCap >= 0 && opusCap <= 10)) throw new Error("--keep is a whole number, --usd goes up to 1 and --opus-usd up to 10.");
const RECOGNIZER = "gpt-6.3-astra", SURE = 80, LEAST = 0.45;

interface Joke { key: string; text: string; planted?: string }
const collection = new DatabaseSync(fromRoot("data/local/bulk.sqlite"), { readOnly: true });
const get = collection.prepare("SELECT text FROM jokes WHERE id = ? AND status = 'published'");
const ranked: Joke[] = (JSON.parse(readFileSync(fromRoot(values.candidates), "utf8")) as number[]).flatMap((id) => {
  const row = get.get(id);
  return row ? [{ key: String(id), text: String(row.text) }] : [];
});
const planted: Joke[] = (JSON.parse(readFileSync(fromRoot("data/local/known/items.json"), "utf8")) as { key: string; group: string; text: string }[])
  .filter((x) => x.group === "usual" || x.group === "reworded").map((x) => ({ key: x.key, text: x.text, planted: x.group }));
const jokes = [...ranked, ...planted], textOf = new Map(jokes.map((j) => [j.key, j.text]));

const db = new DatabaseSync(fromRoot("data/local/known/best.sqlite"));
db.exec(`CREATE TABLE IF NOT EXISTS pairs (joke TEXT NOT NULL, kind TEXT NOT NULL, other TEXT NOT NULL, words REAL, sure INTEGER, jev REAL, opus REAL, PRIMARY KEY (joke, kind, other));
  CREATE TABLE IF NOT EXISTS asked (joke TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS spend (judge TEXT PRIMARY KEY, usd REAL NOT NULL);`);
const spentOn = (judge: string) => Number(db.prepare("SELECT usd FROM spend WHERE judge = ?").get(judge)?.usd ?? 0);
const pay = (judge: string, usd: number) => void db.prepare("INSERT INTO spend VALUES (?, ?) ON CONFLICT DO UPDATE SET usd = usd + excluded.usd").run(judge, usd);
const addPair = db.prepare("INSERT OR IGNORE INTO pairs (joke, kind, other, words, sure) VALUES (?, ?, ?, ?, ?)");
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const split = <T>(list: T[], size: number) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
async function pool<T>(list: T[], atOnce: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: atOnce }, async () => { while (next < list.length) await work(list[next++]!); }));
}

// ---- Candidates by shared words ----
function find() {
  const finder = new RepeatFinder(jokes.map((j) => j.text)), known = [...secondColumn(readFileSync(fromRoot("data/local/known/short-jokes/shortjokes.csv"), "utf8"))];
  for (const text of known) finder.learn(text);
  // About as many of our own, so that our favorite subjects do not count as rare.
  for (const r of collection.prepare("SELECT text FROM jokes WHERE id % 4 = 0").iterate()) finder.learn(String(r.text));
  const listed = finder.search(known.map((text, i) => ({ key: String(i), text })), { keep: 3, least: LEAST });
  const repeated = finder.search(ranked.map((j, i) => ({ key: String(i), text: j.text })), { keep: 3, least: LEAST, allowed: (joke, key) => joke < ranked.length && Number(key) < joke });
  db.exec("BEGIN");
  for (const m of listed) addPair.run(jokes[m.joke]!.key, "listed", m.text, m.score, null);
  for (const m of repeated) addPair.run(jokes[m.joke]!.key, "repeated", ranked[Number(m.key)]!.key, m.score, null);
  db.exec("COMMIT");
  console.log(`By shared words: ${listed.length} pairs with known jokes, ${repeated.length} within the ranking.`);
}

// ---- Jokes Astra recognizes ----
async function recognize() {
  const done = new Set(db.prepare("SELECT joke FROM asked").all().map((r) => String(r.joke)));
  // In a fixed order that looks random, so that the planted ones are spread out.
  const mixed = jokes.map((j, i) => ({ j, at: (i * 7919 + 13) % 10007 })).sort((a, b) => a.at - b.at).map((x) => x.j).filter((j) => !done.has(j.key));
  await pool(split(mixed, 25), 6, async (part) => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const text = await askCodex(RECOGNIZER, part.map((j, i) => `${i + 1}: ${JSON.stringify(j.text)}`).join("\n"), { name: "known", system: KNOWN_JOKE_SYSTEM, schema: KNOWN_JOKE_SCHEMA });
        const { known } = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { known: { n: number; sure: number; version: string }[] };
        if (!known.every((k) => part[k.n - 1] && typeof k.sure === "number" && typeof k.version === "string")) throw new Error("an answer that cannot be read");
        for (const k of known) if (k.version.trim()) addPair.run(part[k.n - 1]!.key, "recognized", k.version, null, k.sure);
        for (const j of part) db.prepare("INSERT OR IGNORE INTO asked VALUES (?)").run(j.key);
        return;
      } catch (error) {
        if (attempt === 3) console.log(`Astra: ${String(error).slice(0, 200)}`);
        else await pause(attempt * 3000);
      }
    }
  });
}

// ---- Are the two the same joke? ----
type Pair = { row: number; a: string; b: string };
const pairs = (where: string): Pair[] => (db.prepare(`SELECT rowid AS row, joke, kind, other FROM pairs WHERE ${where}`).all() as { row: number; joke: string; kind: string; other: string }[]).flatMap((p) => {
  const b = textOf.get(p.joke), a = p.kind === "repeated" ? textOf.get(p.other) : p.other;
  return a && b ? [{ row: p.row, a, b }] : [];
});
const UNSURE = "((kind <> 'recognized' AND jev >= 0.1 AND jev < 0.8) OR (kind = 'recognized' AND sure >= 50))";
async function askJev() {
  const price = (Date.now() < Date.UTC(2027, 0, 1) ? 0.021 : 0.042) / 1e6, worst = 2000 * price;
  const save = db.prepare("UPDATE pairs SET jev = ? WHERE rowid = ?");
  let reserved = 0;
  await pool(split(pairs("jev IS NULL AND kind <> 'recognized'"), 10), 16, async (part) => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (spentOn("jev") + reserved + worst > cap) throw new Error(`Stopped at the $${cap} cap for Jev.`);
      reserved += worst;
      const response = await fetch("https://api.typesafe.ai/v1/systemone", {
        method: "POST", headers: { authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "content-type": "application/json" }, signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({ model: "jev-1.16.0", ...sameJokeRequest(part) }),
      }).catch(() => null);
      const body = response?.ok ? ((await response.json().catch(() => null)) as { answers: Record<string, { noul?: number }>; usage: { input_tokens: number } } | null) : null;
      reserved -= worst;
      // Without an answer it may still have been billed.
      const usd = body ? body.usage.input_tokens * price : !response || response.ok ? worst : 0;
      if (usd) pay("jev", usd);
      const scores = part.map((_, i) => body?.answers[`p${i + 1}`]?.noul);
      if (scores.every((s) => typeof s === "number")) { part.forEach((p, i) => save.run(scores[i]!, p.row)); return; }
      await pause(attempt * 2000);
    }
  });
}
async function askOpus() {
  const opus = new ClaudeCliClient({ model: "claude-opus-5-6", maxUsdPerCall: 0.2, effort: "low" }), save = db.prepare("UPDATE pairs SET opus = ? WHERE rowid = ?");
  await pool(split(pairs(`opus IS NULL AND ${UNSURE}`), 25), 4, async (part) => {
    for (let attempt = 1; attempt <= 3 && spentOn("opus") < opusCap; attempt++) {
      try {
        const answer = await opus.chat({ messages: [{ role: "system", content: SAME_JOKE_SCALE }, { role: "user", content: JSON.stringify(part.map((p, i) => ({ pair: i + 1, A: p.a, B: p.b }))) }], temperature: 0, maxTokens: 2000 });
        pay("opus", answer.costUsd);
        for (const m of answer.text.matchAll(/^\s*(\d+)\s*:\s*(\d+(?:\.\d+)?)/gm)) {
          const p = part[Number(m[1]) - 1];
          if (p && Number(m[2]) <= 10) save.run(Number(m[2]), p.row);
        }
        return;
      } catch (error) {
        if (attempt === 3) console.log(`Opus: ${String(error).slice(0, 150)}`);
        else await pause(attempt * 5000);
      }
    }
  });
}
find();
await Promise.all([recognize(), askJev()]);
await askOpus();
const seen = new Set(db.prepare("SELECT joke FROM asked").all().map((r) => String(r.joke)));
const missing = jokes.filter((j) => !seen.has(j.key)).length, open = pairs("jev IS NULL AND kind <> 'recognized'").length + pairs(`opus IS NULL AND ${UNSURE}`).length;
if (missing || open) throw new Error(`Not finished: ${missing} jokes Astra has not seen and ${open} undecided pairs. Run it again.`);

// ---- The result ----
const found = db.prepare(`SELECT joke, kind, other FROM pairs WHERE CASE WHEN kind = 'recognized' THEN sure >= ${SURE} AND opus >= 6 ELSE jev >= 0.8 OR opus >= 6 END`).all() as { joke: string; kind: string; other: string }[];
const fails = (kind: string) => new Map(found.filter((f) => f.kind === kind).map((f) => [f.joke, f.other]));
const listed = fails("listed"), recognized = fails("recognized"), repeated = found.filter((f) => f.kind === "repeated");
const out = leaveOut(ranked.map((j) => j.key), new Map([...recognized, ...listed]), repeated);
const passed = ranked.filter((j) => !out.has(j.key));
const caught = (group: string) => {
  const list = planted.filter((p) => p.planted === group);
  return `${list.filter((p) => listed.has(p.key) || recognized.has(p.key)).length} of ${list.length}`;
};
const summary = (n: number) => {
  const top = ranked.slice(0, n), known = top.filter((j) => out.get(j.key)?.known);
  return `Best ${n}: ${known.length} already known (${known.filter((j) => listed.has(j.key)).length} found by the list, ${known.filter((j) => recognized.has(j.key)).length} by Astra, the rest by repeating one of those), ${top.filter((j) => out.get(j.key)?.known === false).length} repeat a better one.`;
};
const best = passed.slice(0, keep);
if (best.length < keep) console.log(`Only ${best.length} jokes passed: give it more candidates.`);
const lines = [summary(Math.min(100, keep)), summary(keep), `Planted famous jokes caught: ${caught("usual")} in their usual words, ${caught("reworded")} reworded.`, `The new best ${best.length} reach down to place ${ranked.indexOf(best.at(-1)!) + 1} of the old order.`];
const clean = (text: string) => text.replace(/\s*\n\s*/g, " / ").replace(/([\\`*_<>[\]])/g, "\\$1");
writeFileSync(fromRoot("data/local/original-best.json"), JSON.stringify(best.map((j) => Number(j.key))));
writeFileSync(fromRoot("data/local/original-best.md"), ["# The best jokes, checked for originality", "", ...lines, "", "## The best 100 that pass", "", ...best.slice(0, 100).map((j, i) => `${i + 1}. ${clean(j.text)} *(no. ${j.key})*`), "", `## Left out of the best ${keep}`, "",
  ...ranked.slice(0, keep).flatMap((j, i) => {
    const why = out.get(j.key);
    return why ? [`- Place ${i + 1}, no. ${j.key}: ${clean(j.text)}  \n  *${why.known ? "Already known" : "Repeats a better one"}: ${clean(why.known ? why.other : textOf.get(why.other)!)}*`] : [];
  }), ""].join("\n"));
console.log([...lines, `Jev: $${spentOn("jev").toFixed(4)} billed. Opus: $${spentOn("opus").toFixed(2)} of plan use.`, "Written to data/local/original-best.md and .json."].join("\n"));
db.close();
collection.close();
