// A private page, on this computer only, where people pick the funnier of two of our jokes. It never says who wrote a joke or
// what the AI judges think, so the answers can be used to test and improve them.
// Everyone gets the same pairs in the same order: half from random rated jokes, half from Jev's best 8,500. After the first
// 20, every tenth pair is an earlier one with its sides swapped, which shows how steady a person's own taste is.
// Answers go to data/local/people.sqlite. The collection and the ratings are only read.
// Usage: npx tsx scripts/rate-page.ts [port]    then open http://localhost:4175
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { fromRoot } from "../apps/generator/src/setup.ts";

const port = Number(process.argv[2] ?? 4175);
const db = new DatabaseSync(process.env.PEOPLE_DB ?? fromRoot("data/local/people.sqlite"), { timeout: 30_000 });
db.exec(`PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS pairs (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, a INTEGER NOT NULL, b INTEGER NOT NULL, a_text TEXT NOT NULL, b_text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS answers (
  who TEXT NOT NULL, place INTEGER NOT NULL, pair_id INTEGER NOT NULL REFERENCES pairs, left_id INTEGER NOT NULL,
  winner_id INTEGER, seconds REAL NOT NULL, at TEXT NOT NULL, PRIMARY KEY (who, place)
);`);

// ---- The pairs, chosen once and then kept ----
if (!db.prepare("SELECT 1 FROM pairs LIMIT 1").get()) {
  const ratings = new DatabaseSync(fromRoot("data/local/ratings.sqlite"), { timeout: 30_000 });
  const jokes = new DatabaseSync(fromRoot("data/local/bulk.sqlite"), { timeout: 30_000 });
  const text = jokes.prepare("SELECT text FROM jokes WHERE id = ? AND status = 'published'");
  let seed = 97;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const used = new Set<number>();
  const add = db.prepare("INSERT INTO pairs VALUES (?, ?, ?, ?, ?, ?)");
  const pools = {
    best: ratings.prepare("SELECT joke_id AS id FROM full_ratings ORDER BY score DESC, joke_id LIMIT 8500").all(),
    random: ratings.prepare("SELECT joke_id AS id FROM short_ratings ORDER BY joke_id").all(),
  } as unknown as Record<string, { id: number }[]>;
  const draw = (kind: string): { id: number; text: string } => {
    for (;;) {
      const id = pools[kind]![Math.floor(random() * pools[kind]!.length)]!.id;
      const found = used.has(id) ? undefined : (text.get(id) as { text: string } | undefined);
      if (found) return { id, text: found.text };
    }
  };
  db.exec("BEGIN IMMEDIATE");
  for (let id = 1; id <= 2000; id++) {
    const kind = id % 2 ? "best" : "random";
    const a = draw(kind);
    let b = draw(kind);
    // Similar lengths, so that a pair is not decided by which joke is quicker to read.
    while (b.id === a.id || Math.max(a.text.length, b.text.length) > 1.6 * Math.min(a.text.length, b.text.length)) b = draw(kind);
    used.add(a.id).add(b.id);
    add.run(id, kind, a.id, b.id, a.text, b.text);
  }
  db.exec("COMMIT");
  ratings.close();
  jokes.close();
}

/** Which pair a person sees at a place, counted from 1, and whether it is a repeat with its sides swapped. */
function pairAt(place: number): { id: number; swapped: boolean } {
  const repeats = (p: number) => Math.max(0, Math.floor(p / 10) - 2);
  if (place > 20 && place % 10 === 0) return { id: pairAt(place - 15).id, swapped: true };
  return { id: place - repeats(place), swapped: false };
}
const getPair = db.prepare("SELECT * FROM pairs WHERE id = ?");
const countAnswers = db.prepare("SELECT COALESCE(MAX(place), 0) AS n FROM answers WHERE who = ?");
const save = db.prepare("INSERT INTO answers VALUES (?, ?, ?, ?, ?, ?, ?)");
const undo = db.prepare("DELETE FROM answers WHERE who = ? AND place = ?");
interface Row { id: number; a: number; b: number; a_text: string; b_text: string }
function show(who: string) {
  const done = countAnswers.get(who)!.n as number;
  const { id, swapped } = pairAt(done + 1);
  const row = getPair.get(id) as unknown as Row | undefined;
  if (!row) return { done, left: null, right: null };
  const sides = [{ id: row.a, text: row.a_text }, { id: row.b, text: row.b_text }];
  if (swapped) sides.reverse();
  return { done, pair: id, left: sides[0]!, right: sides[1]! };
}

// ---- The page ----
const FONT = fromRoot("node_modules/@fontsource-variable/shantell-sans/files/shantell-sans-latin-wght-normal.woff2");
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Which is funnier?</title>
<style>
@font-face { font-family: "Shantell Sans Variable"; src: url(/font.woff2) format("woff2"); font-weight: 300 800; }
:root { color-scheme: light; --page: #ffd94a; --ink: #1c1430; --soft: #4e4220; --line: #1c143038; --mark: #5a2a9c; --raised: #ffe98f; --button: #1c1430; --on-button: #ffe682; }
@media (prefers-color-scheme: dark) { :root { color-scheme: dark; --page: #1b1429; --ink: #f6efdc; --soft: #c0b5cf; --line: #f6efdc33; --mark: #ffd94a; --raised: #2c2240; --button: #ffd94a; --on-button: #1b1429; } }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html { background: var(--page); }
body { margin: 0 auto; width: min(100% - 2.5rem, 60rem); padding-block: 1.5rem 3rem; color: var(--ink); font: 500 1.0625rem/1.5 "Shantell Sans Variable", ui-rounded, "Trebuchet MS", sans-serif; }
h1 { margin: 0; font-size: 1.5rem; line-height: 1.25; font-weight: 800; }
p { margin: 0; }
button, input { font: inherit; color: inherit; }
button { cursor: pointer; }
:focus-visible { outline: 3px solid var(--mark); outline-offset: 3px; }
header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 0.25rem 1.5rem; }
#count, #help, .soft { color: var(--soft); }
#start { max-width: 34rem; margin-top: 2rem; display: grid; gap: 1rem; justify-items: start; }
#start input { min-height: 3rem; width: min(100%, 18rem); padding: 0.4rem 0.9rem; border: 2px solid var(--ink); border-radius: 0.8rem; background: var(--raised); }
#start button { min-height: 3rem; padding: 0.4rem 1.3rem; border: 0; border-radius: 0.8rem; font-weight: 700; background: var(--button); color: var(--on-button); }
#start label { font-weight: 700; }
#pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 19rem), 1fr)); gap: 1rem; margin-top: 1.25rem; }
.joke { min-height: 18rem; padding: 1.5rem; border: 2px solid var(--ink); border-radius: 1rem; background: none; text-align: left; font-size: 1.375rem; font-weight: 700; line-height: 1.35; white-space: pre-line; overflow-wrap: anywhere; }
@media (max-width: 42rem) { .joke { min-height: 9rem; font-size: 1.1875rem; } }
@media (hover: hover) { .joke:hover { background: var(--raised); } }
.joke:active { transform: translateY(1px); }
footer { display: flex; justify-content: space-between; align-items: center; gap: 1rem; margin-top: 1rem; }
footer button { min-height: 2.75rem; padding: 0.3rem 1.1rem; border: 2px solid var(--line); border-radius: 0.8rem; background: none; }
footer button:disabled { opacity: 0.45; cursor: default; }
#problem { margin-top: 1rem; font-weight: 700; }
</style>
</head>
<body>
<header><h1>Which is funnier?</h1><p id="count" aria-live="polite"></p></header>
<form id="start" hidden>
  <p>Pick the joke that makes you laugh more. Go with your first reaction, even if both are bad. You can stop at any time and carry on later.</p>
  <label for="name">Your first name</label>
  <input id="name" maxlength="30" autocomplete="off" required>
  <button>Start</button>
</form>
<main id="game" hidden>
  <div id="pair"><button class="joke" id="left"></button><button class="joke" id="right"></button></div>
  <footer><button id="same">Can't choose</button><button id="undo">Undo last</button></footer>
</main>
<p id="end" class="soft" hidden>That was the last pair. Thank you!</p>
<p id="problem" role="alert"></p>
<script>
const $ = (id) => document.getElementById(id);
let who = "", now = null, shownAt = 0, busy = false;
const read = () => { try { return localStorage.getItem("who") || ""; } catch { return ""; } };
async function call(path, body) {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ who, ...body }) });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}
function draw(next) {
  now = next;
  $("count").textContent = next.done === 1 ? "1 pair done" : next.done + " pairs done";
  $("undo").disabled = next.done === 0;
  $("game").hidden = !next.left;
  $("end").hidden = !!next.left;
  if (next.left) { $("left").textContent = next.left.text; $("right").textContent = next.right.text; }
  shownAt = performance.now();
}
async function send(path, body) {
  if (busy) return;
  busy = true;
  try { draw(await call(path, body)); $("problem").textContent = ""; }
  catch { $("problem").textContent = "That did not save. Check that the rating page is still running, then reload."; }
  busy = false;
}
function pick(winner) {
  const seconds = (performance.now() - shownAt) / 1000;
  // Too quick to have read the new pair: a double click on the last one.
  if (seconds < 0.4) return;
  send("/answer", { place: now.done + 1, winner, seconds });
}
$("left").onclick = () => pick(now.left.id);
$("right").onclick = () => pick(now.right.id);
$("same").onclick = () => pick(null);
$("undo").onclick = () => send("/undo", { place: now.done });
async function begin() { $("start").hidden = true; await send("/next", {}); }
$("start").onsubmit = (event) => {
  event.preventDefault();
  who = $("name").value.trim().toLowerCase();
  if (!who) return;
  try { localStorage.setItem("who", who); } catch { /* They will be asked again next time. */ }
  begin();
};
who = read();
if (who) begin(); else { $("start").hidden = false; $("name").focus(); }
</script>
</body>
</html>`;

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of request) if ((text += chunk).length > 2000) throw new Error("too long");
  return JSON.parse(text) as Record<string, unknown>;
}
createServer(async (request, response) => {
  const send = (status: number, type: string, content: string | Buffer) => {
    response.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
    response.end(content);
  };
  try {
    // Other websites open in the browser must not be able to read or add answers.
    const host = request.headers.host ?? "";
    if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) return send(403, "text/plain", "Open this page on localhost.");
    if (request.method === "GET" && request.url === "/") return send(200, "text/html; charset=utf-8", PAGE);
    if (request.method === "GET" && request.url === "/font.woff2" && existsSync(FONT)) return send(200, "font/woff2", readFileSync(FONT));
    if (request.method !== "POST") return send(404, "text/plain", "Not found");
    if (request.headers.origin !== `http://${host}` || request.headers["content-type"] !== "application/json") return send(403, "text/plain", "Not allowed");
    const { who, place, winner, seconds } = await body(request);
    if (typeof who !== "string" || !who || who.length > 30) return send(400, "text/plain", "No name");
    const current = show(who);
    if (request.url === "/answer") {
      if (!current.left || !(winner === null || winner === current.left.id || winner === current.right.id) || typeof seconds !== "number" || !(seconds >= 0)) return send(400, "text/plain", "Bad answer");
      // An answer from another tab that is behind or ahead is not saved; the page is sent the current pair instead.
      if (place === current.done + 1) save.run(who, place, current.pair!, current.left.id, winner as number | null, Math.min(seconds, 3600), new Date().toISOString());
    } else if (request.url === "/undo") {
      if (place === current.done && current.done > 0) undo.run(who, current.done);
    } else if (request.url !== "/next") return send(404, "text/plain", "Not found");
    send(200, "application/json", JSON.stringify(show(who)));
  } catch (error) {
    console.error(error);
    send(500, "text/plain", "Something went wrong");
  }
}).listen(port, "127.0.0.1", () => console.log(`Rate jokes at http://localhost:${port}`));
