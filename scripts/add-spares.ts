// Tops the collection up to a target with spare jokes that have passed every check. Looks only, unless --apply is given.
// The spares file must have been through remove-near-copies.ts --spares and apply-family-check.ts --apply first.
// Usage: npx tsx scripts/add-spares.ts --spares FILE [--target 1000000] [--apply] [--database FILE]
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { fromRoot } from "../apps/generator/src/setup.ts";

const { values } = parseArgs({ options: { spares: { type: "string" }, target: { type: "string", default: "1000000" }, apply: { type: "boolean" }, database: { type: "string", default: "data/local/bulk.sqlite" } } });
if (!values.spares) throw new Error("Give --spares FILE.");
const target = Number(values.target);
const db = new DatabaseSync(fromRoot(values.database), { timeout: 30_000 });
db.prepare("ATTACH ? AS s").run(fromRoot(values.spares));
const number = (sql: string) => Object.values(db.prepare(sql).get()!)[0] as number;
const published = () => number("SELECT COUNT(*) FROM main.jokes WHERE status = 'published'");
const unchecked = number("SELECT COUNT(*) FROM s.jokes WHERE moderation_status = 'unchecked'");
if (unchecked > 0) throw new Error(`${unchecked} spares have not been checked for family-friendliness.`);
const GOOD = "s.jokes AS n WHERE n.status = 'published' AND n.moderation_status = 'safe' AND NOT EXISTS (SELECT 1 FROM main.jokes m WHERE m.text_hash = n.text_hash)";
const gap = target - published();
const good = number(`SELECT COUNT(*) FROM ${GOOD}`);
console.log(`${published()} shown, ${gap} short of ${target}. ${good} good spares.`);
if (values.apply && gap > 0) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`INSERT INTO main.jokes (text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at)
      SELECT text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at FROM ${GOOD} ORDER BY n.id LIMIT ?`).run(gap);
    if (published() !== Math.min(target, target - gap + good) || number("SELECT value FROM main.counters WHERE name = 'published'") !== published()) throw new Error("The counts do not add up, so nothing was changed.");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  console.log(`${published()} shown now. ${number(`SELECT COUNT(*) FROM ${GOOD}`)} good spares left over.`);
}
db.close();
