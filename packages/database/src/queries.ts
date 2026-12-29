import { wilsonLowerBound } from "@omj/analytics";
import { GOAL, type PerformanceRow, type PublicJoke, type ReportReason, type StatsResponse, type VoteValue } from "@omj/shared";
import type { SqlDatabase } from "./sql.ts";

interface JokeRow {
  id: number;
  text: string;
  category: string;
  likes: number;
  dislikes: number;
}
const COLUMNS = "id, text, category, like_count AS likes, dislike_count AS dislikes";

/** Distinct networks that must report a joke before it is hidden pending review. */
export const REPORTS_TO_HIDE = 3;

/**
 * Uniform random published joke. Ids are dense, so this draws random ids and keeps the first
 * published one, which reads a handful of rows whatever the table size.
 */
export async function randomJoke(db: SqlDatabase, exclude: number[] = [], random: () => number = Math.random): Promise<JokeRow | null> {
  const max = (await db.prepare("SELECT MAX(id) AS max FROM jokes").first<{ max: number | null }>())?.max ?? 0;
  if (max === 0) return null;
  const skip = new Set(exclude);
  for (let round = 0; round < 4; round++) {
    const ids = [...new Set(Array.from({ length: 8 }, () => 1 + Math.floor(random() * max)))].filter((id) => !skip.has(id));
    if (ids.length === 0) continue;
    const { results } = await db
      .prepare(`SELECT ${COLUMNS} FROM jokes WHERE status = 'published' AND id IN (${ids.map(() => "?").join(",")})`)
      .bind(...ids)
      .all<JokeRow>();
    const byId = new Map(results.map((row) => [row.id, row]));
    const hit = ids.find((id) => byId.has(id));
    if (hit !== undefined) return byId.get(hit)!;
  }
  // Only reached when nearly everything is excluded or hidden: walk from a random point.
  const start = 1 + Math.floor(random() * max);
  const walk = (avoid: number[]) =>
    db
      .prepare(
        `SELECT ${COLUMNS} FROM jokes WHERE status = 'published' ${avoid.length ? `AND id NOT IN (${avoid.map(() => "?").join(",")})` : ""}
         ORDER BY id < ?, id LIMIT 1`,
      )
      .bind(...avoid, start)
      .first<JokeRow>();
  return (max <= 5_000 ? await walk(exclude) : null) ?? (await db.prepare(`SELECT ${COLUMNS} FROM jokes WHERE status = 'published' AND id >= ? ORDER BY id LIMIT 1`).bind(start).first<JokeRow>()) ?? (await db.prepare(`SELECT ${COLUMNS} FROM jokes WHERE status = 'published' ORDER BY id LIMIT 1`).first<JokeRow>());
}

export function jokeById(db: SqlDatabase, id: number): Promise<JokeRow | null> {
  return db.prepare(`SELECT ${COLUMNS} FROM jokes WHERE id = ? AND status = 'published'`).bind(id).first<JokeRow>();
}

export async function topJokes(db: SqlDatabase, limit = 10): Promise<JokeRow[]> {
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM jokes WHERE status = 'published' AND ranking_score > 0
       ORDER BY ranking_score DESC, like_count DESC, id LIMIT ?`,
    )
    .bind(limit)
    .all<JokeRow>();
  return results;
}

export async function visitorVote(db: SqlDatabase, jokeId: number, visitorId: string | null): Promise<VoteValue> {
  if (!visitorId) return 0;
  const row = await db.prepare("SELECT value FROM votes WHERE joke_id = ? AND visitor_id = ?").bind(jokeId, visitorId).first<{ value: VoteValue }>();
  return row?.value ?? 0;
}

/** Sets, changes or (with 0) removes a visitor's vote. Triggers keep the counts in step. */
export async function setVote(db: SqlDatabase, jokeId: number, visitorId: string, value: VoteValue): Promise<PublicJoke | null> {
  const now = new Date().toISOString();
  const write =
    value === 0
      ? db.prepare("DELETE FROM votes WHERE joke_id = ? AND visitor_id = ?").bind(jokeId, visitorId)
      : db
          .prepare(
            `INSERT INTO votes (joke_id, visitor_id, value, created_at, updated_at)
             SELECT id, ?, ?, ?, ? FROM jokes WHERE id = ? AND status = 'published'
             ON CONFLICT (joke_id, visitor_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .bind(visitorId, value, now, now, jokeId);
  const read = db.prepare(`SELECT ${COLUMNS} FROM jokes WHERE id = ? AND status = 'published'`).bind(jokeId);
  const joke = (await db.batch<JokeRow>([write, read]))[1]?.results[0];
  if (!joke) return null;
  // Guarded on the counts it was computed from, so a slower concurrent vote cannot overwrite a newer score.
  await db
    .prepare("UPDATE jokes SET ranking_score = ? WHERE id = ? AND like_count = ? AND dislike_count = ?")
    .bind(wilsonLowerBound(joke.likes, joke.dislikes), jokeId, joke.likes, joke.dislikes)
    .all();
  return { ...joke, myVote: value };
}

/** Records a report. Returns false if the joke does not exist. */
export async function reportJoke(db: SqlDatabase, jokeId: number, visitorId: string, networkHash: string, reason: ReportReason): Promise<boolean> {
  if (!(await jokeById(db, jokeId))) return false;
  await db.batch([
    db
      .prepare(
        `INSERT INTO reports (joke_id, visitor_id, network_hash, reason, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (joke_id, visitor_id) DO NOTHING`,
      )
      .bind(jokeId, visitorId, networkHash, reason, new Date().toISOString()),
    db
      .prepare(
        `UPDATE jokes SET status = 'hidden' WHERE id = ? AND status = 'published' AND
         (SELECT COUNT(DISTINCT network_hash) FROM reports WHERE joke_id = ? AND review_status = 'open') >= ?`,
      )
      .bind(jokeId, jokeId, REPORTS_TO_HIDE),
  ]);
  return true;
}

export async function headline(db: SqlDatabase): Promise<{ published: number; demo: boolean }> {
  const row = await db
    .prepare("SELECT (SELECT value FROM counters WHERE name = 'published') AS published, (SELECT value FROM meta WHERE key = 'kind') AS kind")
    .first<{ published: number; kind: string | null }>();
  return { published: row?.published ?? 0, demo: row?.kind === "mock" };
}

export async function siteStats(db: SqlDatabase): Promise<StatsResponse> {
  const performance = (column: "model" | "strategy") =>
    db.prepare(
      `SELECT g.name, g.attempts, g.candidates, g.accepted, g.costUsd, COALESCE(v.likes, 0) AS likes, COALESCE(v.dislikes, 0) AS dislikes
       FROM (SELECT ${column} AS name, SUM(attempts) AS attempts, SUM(candidates) AS candidates, SUM(accepted) AS accepted, SUM(cost_usd) AS costUsd
             FROM generation_hourly GROUP BY ${column}) g
       LEFT JOIN (SELECT ${column} AS name, SUM(like_count) AS likes, SUM(dislike_count) AS dislikes
                  FROM jokes WHERE like_count + dislike_count > 0 GROUP BY ${column}) v ON v.name = g.name
       ORDER BY g.accepted DESC`,
    );
  const [head, counters, totals, models, strategies, hours, humor] = await Promise.all([
    headline(db),
    db.prepare("SELECT name, value FROM counters").all<{ name: string; value: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(attempts),0) AS attempts, COALESCE(SUM(candidates),0) AS candidates, COALESCE(SUM(accepted),0) AS accepted,
         COALESCE(SUM(structure),0) AS structure, COALESCE(SUM(exact),0) AS exact, COALESCE(SUM(moderation),0) AS moderation,
         COALESCE(SUM(near),0) AS near, COALESCE(SUM(semantic),0) AS semantic, COALESCE(SUM(quarantined),0) AS quarantined,
         COALESCE(SUM(held),0) AS held, COALESCE(SUM(cost_usd),0) AS cost, COUNT(DISTINCT hour) AS hours FROM generation_hourly`,
      )
      .first<Record<"attempts" | "candidates" | "accepted" | "structure" | "exact" | "moderation" | "near" | "semantic" | "quarantined" | "held" | "cost" | "hours", number>>(),
    performance("model").all<PerformanceRow>(),
    performance("strategy").all<PerformanceRow>(),
    db.prepare("SELECT hour, SUM(accepted) AS accepted FROM generation_hourly GROUP BY hour ORDER BY hour").all<{ hour: string; accepted: number }>(),
    db
      .prepare("SELECT MIN(9, CAST(humor_score * 10 AS INTEGER)) AS bucket, COUNT(*) AS count FROM jokes WHERE humor_score IS NOT NULL GROUP BY 1 ORDER BY 1")
      .all<{ bucket: number; count: number }>(),
  ]);
  const t = totals!;
  const counter = new Map(counters.results.map((c) => [c.name, c.value]));

  // Hourly points for a short history, daily ones once there are more than two days of it.
  const byDay = hours.results.length > 48;
  const points = new Map<string, number>();
  let running = 0;
  for (const { hour, accepted } of hours.results) points.set(byDay ? hour.slice(0, 10) : `${hour}:00Z`, (running += accepted));

  return {
    ...head,
    goal: GOAL,
    attempts: t.attempts,
    candidates: t.candidates,
    rejections: { structure: t.structure, exact: t.exact, moderation: t.moderation, near: t.near, semantic: t.semantic, quarantined: t.quarantined, held: t.held },
    likes: counter.get("likes") ?? 0,
    dislikes: counter.get("dislikes") ?? 0,
    costUsd: t.cost,
    perHour: t.hours > 0 ? t.accepted / t.hours : null,
    models: models.results,
    strategies: strategies.results,
    categories: [...counter]
      .filter(([name, value]) => name.startsWith("category:") && value > 0)
      .map(([name, count]) => ({ name: name.slice(9), count }))
      .sort((a, b) => b.count - a.count),
    progress: [...points].map(([time, total]) => ({ t: time, total })),
    humorScores: humor.results,
    generatedAt: new Date().toISOString(),
  };
}
