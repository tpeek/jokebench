// Removes near-copies from a bulk database, keeping one joke of each kind. Looks only, unless --apply is given.
// Better writers go first, so a joke from a small local model gives way to one from Haiku or Qwen.
// Usage: npx tsx scripts/remove-near-copies.ts [--apply --backup FILE] [database]
//        npx tsx scripts/remove-near-copies.ts --spares FILE --out NEWFILE [database]   Copies the spare jokes that are near-copies
//        of nothing, neither each other nor the database, into NEWFILE. Changes neither of the others.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { normalizeForComparison, punchlineKey, shingles } from "@omj/deduplication";
import { openDatabase } from "@omj/database/node";
import { mix32 } from "@omj/shared";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { apply: { type: "boolean" }, backup: { type: "string" }, spares: { type: "string" }, out: { type: "string" } } });
const file = positionals[0] ?? "data/local/bulk.sqlite";
const listFile = "data/local/near-copies.json";
const db = new DatabaseSync(file);
const count = (from: DatabaseSync) => (from.prepare("SELECT COUNT(*) AS n FROM jokes").get() as { n: number }).n;
const main = count(db);
if (values.spares) {
  if (!values.out || existsSync(values.out)) throw new Error("Give --out with the name of a file that does not exist yet.");
  db.prepare("ATTACH ? AS spares").run(values.spares);
}
const total = main + (values.spares ? (db.prepare("SELECT COUNT(*) AS n FROM spares.jokes").get() as { n: number }).n : 0);

if (values.apply) {
  const list = JSON.parse(readFileSync(listFile, "utf8")) as { total: number; pairs: [number, number][] };
  if (list.total !== total) throw new Error(`The list was made for ${list.total} jokes, but there are ${total}. Make it again.`);
  if (!values.backup || !existsSync(values.backup)) throw new Error("Give --backup FILE, a full copy made first.");
  const backup = new DatabaseSync(`file:${encodeURI(values.backup)}?immutable=1`, { readOnly: true });
  if (count(backup) !== total) throw new Error("The backup does not hold every joke.");
  // Ids are renumbered below, so nothing else may point at them. People's votes are saved by id, here and on Cloudflare.
  if (file.endsWith("bulk.sqlite") && existsSync("data/local/votes.sqlite")) throw new Error("People have voted on these jokes by number, so they can no longer be renumbered. Hide jokes instead.");
  for (const table of ["votes", "reports", "candidates", "evaluations", "comparisons", "best", "vectors", "near_bands", "punchlines"])
    if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw new Error(`The ${table} table refers to joke ids, so this script cannot renumber them.`);
  db.exec("BEGIN IMMEDIATE");
  const remove = db.prepare("DELETE FROM jokes WHERE id = ?");
  for (const [id] of list.pairs) remove.run(id);
  // The site picks a random id, so ids must run from 1 without gaps. Going upwards, the new id is always free.
  const move = db.prepare("UPDATE jokes SET id = ? WHERE id = ?");
  let next = 0;
  for (const { id } of db.prepare("SELECT id FROM jokes ORDER BY id").all() as { id: number }[]) if (++next !== id) move.run(next, id);
  db.exec(`DELETE FROM counters WHERE name LIKE 'category:%';
    INSERT INTO counters SELECT 'category:' || category, COUNT(*) FROM jokes WHERE status = 'published' GROUP BY category;
    UPDATE counters SET value = (SELECT COUNT(*) FROM jokes WHERE status = 'published') WHERE name = 'published';`);
  if (count(db) !== total - list.pairs.length) { db.exec("ROLLBACK"); throw new Error("The count came out wrong, so nothing was changed."); }
  db.exec("COMMIT");
  db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
  console.log(`Removed ${list.pairs.length}, ${count(db)} left.`);
  process.exit();
}

const NEAR = 0.6, NEAR_SAME_PUNCHLINE = 0.25;
// Twice the bands the live index uses: finds about 99% of pairs at 0.6 similarity.
const BANDS = 32, ROWS = 4;
const SEEDS = Uint32Array.from({ length: BANDS * ROWS }, (_, i) => mix32((i + 1) * 0x9e3779b9));
type Row = { id: number; text: string; model: string };
// Spares come after the database and get negative ids here.
const read = db.prepare(values.spares
  ? "SELECT * FROM (SELECT id, text, model FROM main.jokes ORDER BY id) UNION ALL SELECT * FROM (SELECT -id, text, model FROM spares.jokes ORDER BY id)"
  : "SELECT id, text, model FROM jokes ORDER BY model LIKE 'ollama/%', id").iterate() as Iterable<Row>;

// Hash table of kept jokes: one chain per (band, key) slot, held in flat arrays.
const SLOTS = 1 << 22;
const heads = new Int32Array(BANDS * SLOTS).fill(-1);
const links = new Int32Array(BANDS * total);
const sets: Uint32Array[] = [];
const keptIds: number[] = [];
const byPunchline = new Map<number, number[]>();
const seen = new Int32Array(total).fill(-1);
const pairs: [number, number][] = [];
const removedBy = new Map<string, number>();
const minimums = new Uint32Array(SEEDS.length);
const slots = new Int32Array(BANDS);
let n = -1;

function similar(a: Uint32Array, b: Uint32Array, least: number): boolean {
  if (Math.min(a.length, b.length) < least * Math.max(a.length, b.length)) return false;
  let i = 0, j = 0, shared = 0;
  while (i < a.length && j < b.length) {
    if (a[i]! === b[j]!) { shared++; i++; j++; } else if (a[i]! < b[j]!) i++; else j++;
  }
  return shared >= least * (a.length + b.length - shared);
}

for (const row of read) {
  n++;
  const set = Uint32Array.from(shingles(normalizeForComparison(row.text))).sort();
  minimums.fill(0xffffffff);
  for (const item of set) for (let i = 0; i < SEEDS.length; i++) {
    const h = mix32(item ^ SEEDS[i]!);
    if (h < minimums[i]!) minimums[i] = h;
  }
  const punchline = punchlineKey(row.text);
  // The database has been cleaned already, so with --spares only the spares are looked up.
  const look = !values.spares || row.id < 0;
  let match = -1;
  if (look) for (const k of (punchline === null ? undefined : byPunchline.get(punchline)) ?? [])
    if (similar(set, sets[k]!, NEAR_SAME_PUNCHLINE)) { match = k; break; }
  for (let band = 0; band < BANDS; band++) {
    let h = band;
    for (let r = 0; r < ROWS; r++) h = mix32(h ^ minimums[band * ROWS + r]!) + r;
    const slot = (slots[band] = band * SLOTS + ((h >>> 0) % SLOTS));
    for (let k = heads[slot]!; look && k >= 0 && match < 0; k = links[k * BANDS + band]!) {
      if (seen[k] === n) continue;
      seen[k] = n;
      if (similar(set, sets[k]!, NEAR)) match = k;
    }
  }
  if (match >= 0) {
    pairs.push([row.id, keptIds[match]!]);
    removedBy.set(row.model, (removedBy.get(row.model) ?? 0) + 1);
  } else {
    const k = keptIds.push(row.id) - 1;
    sets.push(set);
    if (punchline !== null) (byPunchline.get(punchline) ?? byPunchline.set(punchline, []).get(punchline)!).push(k);
    for (let band = 0; band < BANDS; band++) { links[k * BANDS + band] = heads[slots[band]!]!; heads[slots[band]!] = k; }
  }
  if ((n + 1) % 100_000 === 0) console.log(`${n + 1} compared, ${pairs.length} near-copies, ${Math.round(process.uptime())} s`);
}
if (values.spares) {
  const gone = new Set(pairs.map(([id]) => -id));
  const out = openDatabase(values.out!);
  out.prepare("INSERT OR IGNORE INTO meta SELECT 'kind', 'real' WHERE NOT EXISTS (SELECT 1 FROM meta WHERE 1)").run();
  const rows = db.prepare("SELECT id, text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at FROM spares.jokes ORDER BY id").iterate() as Iterable<Record<string, string | number>>;
  const insert = out.prepare("INSERT INTO jokes (text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  out.exec("BEGIN");
  for (const { id, ...rest } of rows) if (!gone.has(id as number)) insert.run(...Object.values(rest));
  out.exec("COMMIT");
  const ofMain = pairs.filter(([, kept]) => kept > 0).length;
  console.log(`${pairs.length} spares are near-copies (${ofMain} of the database, ${pairs.length - ofMain} of another spare). ${count(out)} saved to ${values.out}.`);
  process.exit();
}
writeFileSync(listFile, JSON.stringify({ total, pairs }));
console.log(`${pairs.length} near-copies of ${total}. List saved to ${listFile}. Nothing was removed.`, Object.fromEntries(removedBy));
