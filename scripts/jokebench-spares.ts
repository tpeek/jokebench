// Gets JokeBench jokes ready to join the website's collection, in a file of their own. Leaves out broken jokes, well-known ones and
// ones that models from several companies wrote. The rest is done by the same scripts as other spares:
//   npx tsx scripts/jokebench-spares.ts --out A
//   npx tsx scripts/remove-near-copies.ts --spares A --out B
//   npx tsx --env-file=.env.local scripts/jev-screen.ts --usd 0.05 --database B --verdicts V
//   npm run family-check -- --checker haiku --database B --verdicts V
//   npx tsx scripts/jokebench-spares.ts --mark B --verdicts V     (stricter than apply-family-check.ts, as Gemma does not read these)
//   npx tsx scripts/add-spares.ts --spares B --target 2000000 [--apply]
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { openDatabase } from "@omj/database/node";
import { structuralProblem, textHash } from "@omj/deduplication";
import { ConceptLibrary } from "@omj/prompts";
import { CATEGORIES } from "@omj/shared";
import { fromRoot } from "../apps/generator/src/setup.ts";

const { values } = parseArgs({ options: { out: { type: "string" }, mark: { type: "string" }, verdicts: { type: "string" } } });

if (values.mark) {
  if (!values.verdicts) throw new Error("Give --verdicts FILE.");
  const db = new DatabaseSync(fromRoot(values.mark));
  db.prepare("ATTACH ? AS v").run(fromRoot(values.verdicts));
  const number = (sql: string) => Object.values(db.prepare(sql).get()!)[0] as number;
  const hash = createHash("sha256");
  for (const joke of db.prepare("SELECT id, text FROM jokes ORDER BY id").iterate()) hash.update(`${joke.id}\t${joke.text}\n`);
  if (db.prepare("SELECT value FROM v.about WHERE name = 'jokes'").get()!.value !== hash.digest("hex")) throw new Error("The jokes have changed since they were checked.");
  const unread = number("SELECT COUNT(*) FROM jokes WHERE id NOT IN (SELECT joke_id FROM v.verdicts WHERE checker = 'haiku') OR id NOT IN (SELECT joke_id FROM v.jev_scores)");
  if (unread > 0) throw new Error(`${unread} jokes have not been read by both Haiku and Jev yet.`);
  db.exec(`UPDATE jokes SET moderation_status = 'safe';
    UPDATE jokes SET status = 'hidden', moderation_status = 'unsafe'
    WHERE id IN (SELECT joke_id FROM v.verdicts WHERE checker = 'haiku' AND flagged = 1) OR id IN (SELECT joke_id FROM v.jev_scores WHERE score >= 0.5)`);
  console.log(`${number("SELECT COUNT(*) FROM jokes WHERE status = 'hidden'")} unsuitable, ${number("SELECT COUNT(*) FROM jokes WHERE status = 'published'")} fine.`);
} else {
  if (!values.out || existsSync(fromRoot(values.out))) throw new Error("Give --out with the name of a file that does not exist yet.");
  const library = ConceptLibrary.load();
  const categories = new Map<string, string>(CATEGORIES.flatMap((c) => library.list(c).map((text) => [text, c] as const)));
  const bench = new DatabaseSync(fromRoot("data/local/jokebench.sqlite"), { readOnly: true });
  // Best models first, so that of two similar jokes the better writer's is kept.
  const rows = bench.prepare(`SELECT j.model, j.n, j.text, s.subject, (SELECT MAX(at) FROM calls c WHERE c.model = j.model) AS at
    FROM jokes j JOIN subjects s ON s.n = j.n JOIN standings t ON t.model = j.model
    WHERE j.text IS NOT NULL AND j.problem IS NULL AND NOT EXISTS (SELECT 1 FROM lost_jokes l WHERE l.model = j.model AND l.n = j.n)
    ORDER BY t.place, j.n`).all() as { model: string; n: number; text: string; subject: string; at: string }[];
  const out = openDatabase(fromRoot(values.out));
  out.exec("INSERT OR IGNORE INTO meta VALUES ('kind', 'real')");
  const insert = out.prepare(`INSERT OR IGNORE INTO jokes (text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at)
    VALUES (?, ?, ?, ?, 'jokebench', ?, 'unchecked', ?, ?)`);
  let added = 0, malformed = 0;
  out.exec("BEGIN");
  for (const r of rows) {
    const category = categories.get(r.subject);
    if (!category) throw new Error(`No category for the subject "${r.subject}".`);
    if (structuralProblem(r.text)) { malformed++; continue; }
    added += Number(insert.run(r.text, textHash(r.text), category, r.model, JSON.stringify({ jokebench: r.n, concepts: [r.subject] }), r.at, new Date().toISOString()).changes);
  }
  out.exec("COMMIT");
  console.log(`${rows.length} usable jokes: ${added} saved, ${malformed} badly formed, ${rows.length - added - malformed} exact copies.`);
}
