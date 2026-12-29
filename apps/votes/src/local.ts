// The vote service inside the website's own local server, so that votes and reports work without Cloudflare. They are kept in
// data/local/votes.sqlite, or wherever VOTES_DB says (tests use ":memory:").
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { handleVote, type VoteDatabase } from "./vote.ts";

const MIGRATIONS = resolve(import.meta.dirname, "../migrations");

export function openVotes(file: string): VoteDatabase & { sqlite: DatabaseSync } {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const sqlite = new DatabaseSync(file, { timeout: 5_000 });
  // Each file only creates what is missing, so all of them can run every time.
  for (const name of readdirSync(MIGRATIONS).sort()) sqlite.exec(readFileSync(resolve(MIGRATIONS, name), "utf8"));
  return { sqlite, prepare: (sql) => ({ bind: (...values) => ({ run: async () => sqlite.prepare(sql).run(...values) }) }) };
}

export const isLocal = (origin: string) => /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);

export function localVotes(root: string) {
  const setting = process.env.VOTES_DB ?? "data/local/votes.sqlite";
  const db = openVotes(setting === ":memory:" ? setting : resolve(root, setting));
  return async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const method = request.method ?? "GET";
    const answer = await handleVote(
      new Request("http://localhost/vote", { method, headers: { origin: request.headers.origin ?? "" }, ...(method === "POST" && { body: Buffer.concat(chunks).toString() }) }),
      { db, allowed: isLocal, withinLimit: async () => true },
    );
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(await answer.text());
  };
}
