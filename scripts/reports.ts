// Lists the jokes people have reported, most reported first, from this computer and from Cloudflare. Also hides or shows jokes.
// Usage: npm run reports [-- --hide 123,456 | --show 123]. After hiding: npm run site:million, then publish the site.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { fromRoot } from "../apps/generator/src/setup.ts";

const { values } = parseArgs({ options: { hide: { type: "string" }, show: { type: "string" }, database: { type: "string", default: "data/local/bulk.sqlite" } } });
if (values.hide && values.show) throw new Error("Use --hide or --show, not both.");
const jokes = new DatabaseSync(fromRoot(values.database), { timeout: 30_000 });
const find = jokes.prepare("SELECT text, status FROM jokes WHERE id = ?");

const chosen = values.hide ?? values.show;
if (chosen !== undefined) {
  const ids = chosen.split(",").map(Number), status = values.hide ? "hidden" : "published";
  // Jokes the family check hid stay hidden, so --show only undoes --hide.
  const allowed = (id: number) => { const at = jokes.prepare("SELECT moderation_status AS m FROM jokes WHERE id = ?").get(id); return at !== undefined && (status === "hidden" || at.m === "safe"); };
  const wrong = ids.filter((id) => !allowed(id));
  if (wrong.length > 0) {
    console.error(`Nothing was changed. No such joke, or the family check hid it: ${wrong.join(", ")}`);
    process.exit(1);
  }
  for (const id of ids) jokes.prepare("UPDATE jokes SET status = ? WHERE id = ?").run(status, id);
  console.log(`${ids.length === 1 ? "1 joke is" : `${ids.length} jokes are`} now ${status === "hidden" ? "hidden" : "shown"}. Run npm run site:million to update the site's files.`);
  const rankings = fromRoot("apps/web/public/data/jokebench.json");
  const shown = existsSync(rankings) ? readFileSync(rankings, "utf8") : "";
  for (const id of ids) if (values.hide && shown.includes(JSON.stringify(find.get(id)!.text))) console.log(`Joke ${id} is also an example on the Rankings page, which this does not change.`);
} else {
  const QUERY = "SELECT joke_id, reason FROM reports";
  type Report = { joke_id: number; reason: string };
  const local = fromRoot("data/local/votes.sqlite");
  const reports: Report[] = [];
  if (existsSync(local)) {
    const db = new DatabaseSync(local, { readOnly: true });
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'reports'").get()) reports.push(...(db.prepare(QUERY).all() as unknown as Report[]));
    db.close();
  }
  try {
    const answer = execFileSync("npx", ["wrangler", "d1", "execute", "jokes-votes", "--remote", "-c", fromRoot("apps/votes/wrangler.jsonc"), "--json", "--command", QUERY], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
    reports.push(...(JSON.parse(answer) as [{ results: Report[] }])[0].results);
  } catch {
    console.log("Couldn't read the online reports, so these are only the ones from this computer. Check that you're signed in: npx wrangler login\n");
  }
  const byJoke = new Map<number, Map<string, number>>();
  for (const { joke_id: id, reason } of reports) {
    const reasons = byJoke.get(id) ?? byJoke.set(id, new Map()).get(id)!;
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  const total = (reasons: Map<string, number>) => [...reasons.values()].reduce((a, b) => a + b, 0);
  const open = [...byJoke].filter(([id]) => find.get(id)?.status === "published").sort(([, a], [, b]) => total(b) - total(a));
  for (const [id, reasons] of open) console.log(`${id}  ${[...reasons].map(([reason, n]) => `${reason.replaceAll("_", " ")} ${n}`).join(", ")}\n    ${(find.get(id)!.text as string).replaceAll("\n", " / ")}\n`);
  console.log(`${open.length} reported ${open.length === 1 ? "joke is" : "jokes are"} still shown. To hide one: npm run reports -- --hide NUMBER`);
}
jokes.close();
