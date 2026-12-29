// The vote service inside the website's own local server, so that votes work without Cloudflare. They are kept in
// data/local/votes.sqlite, or wherever VOTES_DB says (tests use ":memory:").
import { mkdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { handleVote, type VoteDatabase } from "./vote.ts";

export function openVotes(file: string, schema: string): VoteDatabase & { sqlite: DatabaseSync } {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const sqlite = new DatabaseSync(file, { timeout: 5_000 });
  sqlite.exec(schema);
  return { sqlite, prepare: (sql) => ({ bind: (...values) => ({ run: async () => sqlite.prepare(sql).run(...values) }) }) };
}

export const isLocal = (origin: string) => /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);

export function localVotes(root: string) {
  const setting = process.env.VOTES_DB ?? "data/local/votes.sqlite";
  const db = openVotes(setting === ":memory:" ? setting : resolve(root, setting), readFileSync(resolve(root, "apps/votes/migrations/0001_votes.sql"), "utf8"));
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
