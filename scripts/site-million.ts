// Writes the million jokes and the best 500 to apps/web/public/data for the website. Reads local files only.
// Usage: npm run site:million (after rank-jokes.ts and check-best.ts, which leaves out jokes that are not original)
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { collectionStats, exportSite } from "../apps/generator/src/site.ts";
import { fromRoot } from "../apps/generator/src/setup.ts";

const best = JSON.parse(readFileSync(fromRoot("data/local/original-best.json"), "utf8")) as number[];
const db = new DatabaseSync(fromRoot("data/local/bulk.sqlite"), { timeout: 30_000 });
const ratings = fromRoot("data/local/ratings.sqlite");
const { published, lastId } = await exportSite(db, fromRoot("apps/web/public/data"), best, collectionStats(db, existsSync(ratings) ? ratings : undefined));
db.close();
console.log(`Wrote ${published.toLocaleString()} jokes, with ids up to ${lastId.toLocaleString()}, and the best ${best.length}.`);
