// JokeBench, originality step 2: decides which of the pairs found by jokebench-similar.py are the same joke. Jev reads every pair,
// ten to a request (column jev10): under 0.1 they differ, 0.8 or more they are the same. The first 13,000 were read one at a time
// (column jev), where 0.5 or more is the same. Opus reads the ones between and scores them 0 to 10; 6 or more is the same.
// The cutoffs come from 70 pairs labelled by hand (check-same-joke.ts). Neither is told who wrote the jokes.
// Jev costs about $0.0023 per 1,000 pairs until 2027-01-01, then double (three times that one at a time). Opus uses the owner's Claude plan, so it adds no bill.
// Verdicts are kept by text in the table `pairs`, so running it again only asks about new pairs.
// Usage: npx tsx --env-file=.env.local scripts/jokebench-original.ts [--jev-usd 0.1] [--claude-usd 4]
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { ClaudeCliClient } from "@omj/generation";
import { BENCH_DB } from "./jokebench-lib.ts";
import { SAME_JOKE_SCALE, sameJokeRequest } from "./same-joke.ts";

const { values } = parseArgs({ options: { "jev-usd": { type: "string", default: "0.15" }, "claude-usd": { type: "string", default: "4" } } });
const jevCap = Number(values["jev-usd"]), claudeCap = Number(values["claude-usd"]);
if (!(jevCap > 0 && jevCap <= 1 && claudeCap >= 0 && claudeCap <= 10)) throw new Error("--jev-usd goes up to 1 and --claude-usd up to 10.");
const PRICE = (Date.now() < Date.UTC(2027, 0, 1) ? 0.021 : 0.042) / 1e6;
const db = new DatabaseSync(BENCH_DB, { timeout: 30_000 });
db.exec(`CREATE TABLE IF NOT EXISTS pairs (a TEXT NOT NULL, b TEXT NOT NULL, jev REAL, jev10 REAL, opus REAL, PRIMARY KEY (a, b)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS pair_spend (judge TEXT NOT NULL, usd REAL NOT NULL, at TEXT NOT NULL);
INSERT OR IGNORE INTO pairs (a, b) SELECT DISTINCT min(j.text, s.text), max(j.text, s.text) FROM similar s JOIN jokes j ON j.model = s.model AND j.n = s.n;`);
const spent = (judge: string) => db.prepare("SELECT COALESCE(SUM(usd), 0) AS n FROM pair_spend WHERE judge = ?").get(judge)!.n as number;
const pay = (judge: string, usd: number) => db.prepare("INSERT INTO pair_spend VALUES (?, ?, ?)").run(judge, usd, new Date().toISOString());
type Pair = { a: string; b: string };
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

// ---- Jev ----
const plain = (t: string) => t.toLowerCase().replace(/[^a-z0-9]/g, "");
const saveJev = db.prepare("UPDATE pairs SET jev10 = ? WHERE a = ? AND b = ?");
const forJev = (db.prepare("SELECT a, b FROM pairs WHERE jev IS NULL AND jev10 IS NULL").all() as Pair[]).filter((p) => plain(p.a) !== plain(p.b) || !saveJev.run(1, p.a, p.b).changes);
const requests = Array.from({ length: Math.ceil(forJev.length / 10) }, (_, i) => forJev.slice(i * 10, (i + 1) * 10));
let jevUsd = spent("jev"), stopped = "";
const jevBefore = jevUsd;
await Promise.all(Array.from({ length: 16 }, async () => {
  for (let part = requests.shift(); part && !stopped; part = requests.shift()) for (let attempt = 1; ; attempt++) {
    // Room for the requests already on their way.
    if (jevUsd + 16 * 1500 * PRICE > jevCap) { stopped = `Jev reached $${jevCap}`; break; }
    const response = await fetch("https://api.typesafe.ai/v1/systemone", {
      method: "POST", headers: { authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "content-type": "application/json" }, signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({ model: "jev-1.16.0", ...sameJokeRequest(part) }),
    }).catch(() => null);
    if (response?.ok) {
      const body = (await response.json()) as { answers: Record<string, { noul: number }>; usage: { input_tokens: number } };
      jevUsd += body.usage.input_tokens * PRICE;
      part.forEach((p, i) => saveJev.run(body.answers[`p${i + 1}`]!.noul, p.a, p.b));
      break;
    }
    if (attempt === 5 || (response && response.status !== 429 && response.status < 500)) { stopped ||= `Jev: HTTP ${response?.status ?? "no answer"}`; break; }
    await pause(attempt * 2000);
  }
}));
if (jevUsd > jevBefore) pay("jev", jevUsd - jevBefore);
console.log(`Jev: $${jevUsd.toFixed(3)} in all.${stopped ? ` Stopped: ${stopped}` : ""}`);

// ---- Opus ----
const UNSURE = "((jev >= 0.1 AND jev < 0.5) OR (jev10 >= 0.1 AND jev10 < 0.8))";
const between = db.prepare(`SELECT a, b FROM pairs WHERE ${UNSURE} AND opus IS NULL`).all() as Pair[];
const calls = Array.from({ length: Math.ceil(between.length / 25) }, (_, i) => between.slice(i * 25, (i + 1) * 25));
console.log(`Opus: ${between.length} pairs in ${calls.length} calls.`);
const saveOpus = db.prepare("UPDATE pairs SET opus = ? WHERE a = ? AND b = ?");
const client = new ClaudeCliClient({ model: "claude-opus-5-6", maxUsdPerCall: 0.2, effort: "low" });
let claudeUsd = spent("opus");
stopped = "";
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let call = calls.shift(); call && !stopped; call = calls.shift()) for (let attempt = 1; ; attempt++) {
    if (claudeUsd >= claudeCap) { stopped = `reached $${claudeCap} of plan use`; break; }
    try {
      const answer = await client.chat({ messages: [{ role: "system", content: SAME_JOKE_SCALE }, { role: "user", content: JSON.stringify(call.map((p, i) => ({ pair: i + 1, A: p.a, B: p.b }))) }], temperature: 0, maxTokens: 2000 });
      claudeUsd += answer.costUsd;
      pay("opus", answer.costUsd);
      for (const m of answer.text.matchAll(/^\s*(\d+)\s*:\s*(\d+(?:\.\d+)?)/gm)) {
        const p = call[Number(m[1]) - 1];
        if (p && Number(m[2]) <= 10) saveOpus.run(Number(m[2]), p.a, p.b);
      }
      break;
    } catch (error) {
      if (attempt === 3) { stopped = String(error).slice(0, 200); break; }
      await pause(attempt * 5000);
    }
  }
}));
const left = db.prepare(`SELECT COUNT(*) AS n FROM pairs WHERE (jev IS NULL AND jev10 IS NULL) OR (${UNSURE} AND opus IS NULL)`).get()!.n;
const same = db.prepare("SELECT COUNT(*) AS n FROM pairs WHERE jev >= 0.5 OR jev10 >= 0.8 OR opus >= 6").get()!.n;
console.log(`${same} pairs are the same joke, ${left} still to read. Opus: $${claudeUsd.toFixed(2)} of plan use at API prices.${stopped ? ` Stopped: ${stopped}` : ""}`);
