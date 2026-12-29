import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { siteStats } from "@omj/database";
import { asSqlDatabase } from "@omj/database/node";
import { CHUNK_SIZE, type BestJokes, type CollectionStats, type JokeChunk, type Manifest } from "@omj/shared";

/**
 * Writes everything the static website reads. A joke's file depends only on its id, so publishing
 * more jokes adds files and leaves nearly all existing ones unchanged. Other files there, such as
 * jokebench.json, are left alone. `bestIds` replaces the database's own list of the best jokes,
 * and `collection` adds figures for the statistics page.
 */
export async function exportSite(db: DatabaseSync, directory: string, bestIds?: number[], collection?: CollectionStats): Promise<Manifest> {
  if (existsSync(directory) && readdirSync(directory).length > 0 && !existsSync(join(directory, "manifest.json"))) {
    throw new Error(`${directory} holds files that are not a joke export, so it was left alone.`);
  }
  const stats = await siteStats(asSqlDatabase(db));
  for (const name of ["manifest.json", "best.json", "stats.json", "jokes"]) rmSync(join(directory, name), { recursive: true, force: true });
  mkdirSync(join(directory, "jokes"), { recursive: true });

  let lastId = 0;
  let chunk: JokeChunk = [];
  let number = 0;
  const flush = () => {
    if (chunk.length > 0) writeFileSync(join(directory, "jokes", `${number}.json`), JSON.stringify(chunk));
    chunk = [];
  };
  for (const row of db.prepare("SELECT id, text FROM jokes WHERE status = 'published' ORDER BY id").iterate() as Iterable<{ id: number; text: string }>) {
    const mine = Math.floor((row.id - 1) / CHUNK_SIZE);
    if (mine !== number) {
      flush();
      number = mine;
    }
    chunk.push([row.id, row.text]);
    lastId = row.id;
  }
  flush();
  const ids = bestIds ?? (db.prepare("SELECT joke_id AS id FROM best ORDER BY rank").all() as { id: number }[]).map((row) => row.id);
  const find = db.prepare("SELECT text FROM jokes WHERE id = ? AND status = 'published'");
  const best: BestJokes = ids.flatMap((id) => {
    const row = find.get(id) as { text: string } | undefined;
    return row ? [[id, row.text] as BestJokes[number]] : [];
  });
  writeFileSync(join(directory, "best.json"), JSON.stringify(best));
  const manifest: Manifest = { published: stats.published, goal: stats.goal, demo: stats.demo, lastId };
  writeFileSync(join(directory, "stats.json"), JSON.stringify({ ...stats, collection }));
  // Last, so that a manifest only ever exists beside a complete export.
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
  return manifest;
}

const NAMES: Record<string, string> = { "claude-haiku-5-5": "Claude Haiku 5.5", "qwen4-35b-a3b": "Qwen4 35B", "llama3.2:1b": "Llama 3.2 1B" };
/** The same model reached in two ways counts once: only the last part of its id matters, without quantisation or price tags. */
const modelId = (model: string) => model.split("/").at(-1)!.replace(/-instruct-q\w+$|:free$/, "");

/** Figures about the published jokes themselves. `ratings` is the database written by scripts/rate-jokes.ts, if there is one. */
export function collectionStats(db: DatabaseSync, ratings?: string): CollectionStats {
  const sums = new Map<string, { jokes: number; rated: number; total: number }>();
  const of = (model: string) => {
    const id = modelId(model);
    return sums.get(id) ?? sums.set(id, { jokes: 0, rated: 0, total: 0 }).get(id)!;
  };
  for (const row of db.prepare("SELECT model, COUNT(*) AS n FROM jokes WHERE status = 'published' GROUP BY model").all()) of(row.model as string).jokes += row.n as number;
  const steps = new Map<number, number>();
  if (ratings) {
    db.prepare("ATTACH ? AS ratings").run(ratings);
    try {
      const rows = db.prepare("SELECT j.model, CAST(r.score * 2 AS INTEGER) AS step, COUNT(*) AS n, SUM(r.score) AS total FROM ratings.short_ratings r JOIN jokes j ON j.id = r.joke_id WHERE j.status = 'published' GROUP BY 1, 2").all();
      for (const row of rows) {
        const sum = of(row.model as string);
        sum.rated += row.n as number;
        sum.total += row.total as number;
        steps.set(row.step as number, (steps.get(row.step as number) ?? 0) + (row.n as number));
      }
    } finally {
      db.exec("DETACH ratings");
    }
  }
  const all = [...sums.values()], add = (key: "jokes" | "rated" | "total") => all.reduce((n, s) => n + s[key], 0);
  const jokes = add("jokes"), rated = add("rated");
  return {
    models: sums.size,
    hidden: db.prepare("SELECT COUNT(*) AS n FROM jokes WHERE status = 'hidden'").get()!.n as number,
    writers: [...sums].filter(([, s]) => s.jokes >= jokes / 100).sort(([, a], [, b]) => b.jokes - a.jokes)
      .map(([id, s]) => ({ name: NAMES[id] ?? id, jokes: s.jokes, rated: s.rated, average: s.rated ? s.total / s.rated : null })),
    ratings: rated ? { rated, average: add("total") / rated, steps: [...steps].sort(([a], [b]) => a - b).map(([step, count]) => ({ from: step / 2, count })) } : null,
  };
}
