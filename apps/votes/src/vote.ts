// Saves likes and dislikes. The same code runs on Cloudflare (worker.ts) and inside the local website (local.ts).

/** The little of Cloudflare's D1 that is used here. */
export interface VoteDatabase {
  prepare(sql: string): { bind(...values: (string | number)[]): { run(): Promise<unknown> } };
}
export interface VoteServices {
  db: VoteDatabase;
  /** Whether a website may send votes, given its address. */
  allowed(origin: string): boolean;
  /** False once a sender has voted too often in the last minute. */
  withinLimit(): Promise<boolean>;
}

const VISITOR = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_JOKE = 10_000_000;

export async function handleVote(request: Request, { db, allowed, withinLimit }: VoteServices): Promise<Response> {
  const origin = request.headers.get("origin") ?? "";
  if (!allowed(origin)) return Response.json({ error: "Votes can only come from the website." }, { status: 403 });
  const headers = { "access-control-allow-origin": origin, vary: "Origin", "cache-control": "no-store" };
  const refuse = (status: number, error: string) => Response.json({ error }, { status, headers });
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...headers, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" } });
  }
  if (request.method !== "POST") return refuse(405, "Send votes with POST.");
  if (!(await withinLimit())) return refuse(429, "That's a lot of votes. Try again in a minute.");

  const text = await request.text();
  let body: { joke?: unknown; value?: unknown; visitor?: unknown } | null = null;
  try { body = text.length <= 200 ? JSON.parse(text) : null; } catch { /* Refused below. */ }
  const { joke, value, visitor } = body ?? {};
  if (typeof joke !== "number" || !Number.isInteger(joke) || joke < 1 || joke > MAX_JOKE || typeof visitor !== "string" || !VISITOR.test(visitor) || (value !== 1 && value !== 0 && value !== -1)) {
    return refuse(400, "That vote couldn't be read.");
  }
  try {
    const now = new Date().toISOString();
    if (value === 0) await db.prepare("DELETE FROM votes WHERE joke_id = ? AND visitor = ?").bind(joke, visitor).run();
    else await db.prepare("INSERT INTO votes VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(joke, visitor, value, now, now).run();
  } catch (error) {
    console.error(error);
    return refuse(500, "Try again in a moment.");
  }
  return Response.json({ ok: true }, { headers });
}
