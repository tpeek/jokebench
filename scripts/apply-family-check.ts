// Hides the jokes the family-friendly check found unsuitable, and marks the rest as checked. Nothing is deleted:
// --undo shows them all again. Looks only, unless --apply or --undo is given.
// Rule ("balanced", chosen by the owner): everything gemma4:26b flagged, plus Haiku's flags that Jev scored 0.5 or more.
// Usage: npx tsx scripts/apply-family-check.ts [--apply | --undo] [--database FILE --verdicts FILE]
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { fromRoot } from "../apps/generator/src/setup.ts";

const { values } = parseArgs({ options: { apply: { type: "boolean" }, undo: { type: "boolean" }, database: { type: "string", default: "data/local/bulk.sqlite" }, verdicts: { type: "string", default: "data/local/family-check/verdicts.sqlite" } } });
const db = new DatabaseSync(fromRoot(values.database), { timeout: 30_000 });
db.prepare("ATTACH ? AS v").run(fromRoot(values.verdicts));
const number = (sql: string) => Object.values(db.prepare(sql).get()!)[0] as number;

// Verdicts are stored by joke id, so make sure they belong to these jokes. Jokes added since then were checked elsewhere.
const last = number("SELECT MAX(joke_id) FROM v.verdicts WHERE checker = 'haiku'");
const hash = createHash("sha256");
for (const joke of db.prepare("SELECT id, text FROM jokes WHERE id <= ? ORDER BY id").iterate(last)) hash.update(`${joke.id}\t${joke.text}\n`);
if (db.prepare("SELECT value FROM v.about WHERE name = 'jokes'").get()!.value !== hash.digest("hex")) throw new Error("The jokes have changed since they were checked.");
const unread = number(`SELECT COUNT(*) FROM jokes WHERE id <= ${last} AND id NOT IN (SELECT joke_id FROM v.verdicts WHERE checker = 'haiku')`);
if (unread > 0) throw new Error(`Haiku has not read ${unread} jokes yet.`);

db.exec(`CREATE TEMP TABLE unsuitable AS
  SELECT joke_id AS id FROM v.verdicts WHERE checker = 'gemma4:26b' AND flagged = 1
  UNION SELECT h.joke_id FROM v.verdicts h JOIN v.jev_scores s USING (joke_id) WHERE h.checker = 'haiku' AND h.flagged = 1 AND s.score >= 0.5`);
console.log(`${number("SELECT COUNT(*) FROM unsuitable")} unsuitable of ${number("SELECT COUNT(*) FROM jokes")}.`);
if (values.apply || values.undo) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(values.undo
      ? `UPDATE jokes SET status = 'published' WHERE status = 'hidden' AND moderation_status = 'unsafe' AND id <= ${last}; UPDATE jokes SET moderation_status = 'unchecked' WHERE id <= ${last}`
      : `UPDATE jokes SET status = 'hidden', moderation_status = 'unsafe' WHERE id IN (SELECT id FROM unsuitable);
         UPDATE jokes SET moderation_status = 'safe' WHERE moderation_status = 'unchecked'`);
    if (number("SELECT value FROM counters WHERE name = 'published'") !== number("SELECT COUNT(*) FROM jokes WHERE status = 'published'")) throw new Error("The counters do not match, so nothing was changed.");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
console.log(db.prepare("SELECT status, moderation_status, COUNT(*) AS jokes FROM jokes GROUP BY 1, 2").all().map((r) => Object.values(r).join("  ")).join("\n"));
db.close();
