import { Hono, type Context } from "hono";
import { getSignedCookie, setSignedCookie } from "hono/cookie";
import { headline, jokeById, randomJoke, reportJoke, setVote, siteStats, topJokes, visitorVote, type SqlDatabase } from "@omj/database";
import { GOAL, reportBody, voteBody, type PublicJoke, type RandomResponse, type TopResponse } from "@omj/shared";

/** Resolves to false once a key has used up its allowance. */
export type RateLimiter = (key: string) => Promise<boolean>;

export interface Services {
  db: SqlDatabase;
  /** Signs the anonymous visitor cookie, so ids cannot be made up. */
  secret: string;
  clientIp: string;
  secureCookies: boolean;
  limits: { read: RateLimiter; vote: RateLimiter; report: RateLimiter };
}

const COOKIE = "visitor";
const YEAR = 60 * 60 * 24 * 365;
const MAX_EXCLUDED = 50;

export function createApp<B extends object>(services: (c: Context<{ Bindings: B }>) => Services) {
  type AppEnv = { Bindings: B; Variables: { s: Services } };
  type Ctx = Context<AppEnv>;
  const app = new Hono<AppEnv>();

  const cache = new Map<string, { expires: number; value: Promise<unknown> }>();
  const cached = <T>(key: string, seconds: number, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value as Promise<T>;
    const value = load();
    cache.set(key, { expires: Date.now() + seconds * 1000, value });
    value.catch(() => cache.delete(key));
    return value;
  };

  const readVisitor = async (c: Ctx) => (await getSignedCookie(c, c.get("s").secret, COOKIE)) || null;
  /** The cookie is only set once a visitor votes or reports, never for reading. */
  const ensureVisitor = async (c: Ctx) => {
    const { secret, secureCookies } = c.get("s");
    const id = (await readVisitor(c)) ?? crypto.randomUUID();
    await setSignedCookie(c, COOKIE, id, secret, { httpOnly: true, sameSite: "Lax", secure: secureCookies, path: "/", maxAge: YEAR });
    return id;
  };

  app.use("/api/*", async (c, next) => {
    const s = services(c as unknown as Context<{ Bindings: B }>);
    c.set("s", s);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "no-store");
    const reading = c.req.method === "GET";
    // Browsers label cross-site requests, so this stops other sites voting on a visitor's behalf.
    const site = c.req.header("sec-fetch-site");
    if (!reading && site && site !== "same-origin") return c.json({ error: "Cross-site request refused." }, 403);
    const limit = reading ? s.limits.read : c.req.path.endsWith("/report") ? s.limits.report : s.limits.vote;
    if (!(await limit(await networkHash(s)))) {
      c.header("Retry-After", "60");
      return c.json({ error: "Too many requests. Try again in a minute." }, 429);
    }
    await next();
  });

  app.get("/api/jokes/random", async (c) => {
    const { db } = c.get("s");
    const exclude = (c.req.query("exclude") ?? "")
      .split(",", MAX_EXCLUDED)
      .map(Number)
      .filter((n) => Number.isSafeInteger(n) && n > 0);
    const [joke, head, visitor] = await Promise.all([randomJoke(db, exclude), headline(db), readVisitor(c)]);
    return c.json<RandomResponse>({ joke: joke && { ...joke, myVote: await visitorVote(db, joke.id, visitor) }, goal: GOAL, ...head });
  });

  app.get("/api/jokes/top", async (c) => {
    const { db } = c.get("s");
    const top = await cached<TopResponse>("top", 60, async () => ({ jokes: await topJokes(db) }));
    return c.json(top);
  });

  app.get("/api/stats", async (c) => {
    const { db } = c.get("s");
    return c.json(await cached("stats", 120, () => siteStats(db)));
  });

  app.get("/api/jokes/:id{[0-9]{1,12}}", async (c) => {
    const { db } = c.get("s");
    const joke = await jokeById(db, Number(c.req.param("id")));
    if (!joke) return c.json({ error: "Joke not found." }, 404);
    return c.json<PublicJoke>({ ...joke, myVote: await visitorVote(db, joke.id, await readVisitor(c)) });
  });

  app.post("/api/jokes/:id{[0-9]{1,12}}/vote", async (c) => {
    const body = voteBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "The vote must be 1, 0 or -1." }, 400);
    const joke = await setVote(c.get("s").db, Number(c.req.param("id")), await ensureVisitor(c), body.data.value);
    return joke ? c.json(joke) : c.json({ error: "Joke not found." }, 404);
  });

  app.post("/api/jokes/:id{[0-9]{1,12}}/report", async (c) => {
    const body = reportBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "Choose a reason from the list." }, 400);
    const s = c.get("s");
    const found = await reportJoke(s.db, Number(c.req.param("id")), await ensureVisitor(c), await networkHash(s), body.data.reason);
    return found ? c.json({ ok: true }, 201) : c.json({ error: "Joke not found." }, 404);
  });

  app.all("/api/*", (c) => c.json({ error: "Not found." }, 404));
  app.onError((error, c) => {
    console.error(error);
    return c.json({ error: "Something went wrong." }, 500);
  });
  return app;
}

/** A keyed hash, so addresses are never stored. IPv6 is cut to the /64 that one household shares. */
async function networkHash({ clientIp, secret }: Services): Promise<string> {
  const isIpv6 = clientIp.includes(":") && !clientIp.includes(".");
  const network = isIpv6 ? expandIpv6(clientIp).slice(0, 4).join(":") : clientIp;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`network:${network}`)));
  return Array.from(signature.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}

function expandIpv6(ip: string): string[] {
  const [head = "", tail = ""] = ip.split("::");
  const left = head.split(":").filter(Boolean);
  const right = tail.split(":").filter(Boolean);
  return [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
}

/** Fixed-window limiter for a single process. */
export function memoryLimiter(limit: number, periodMs = 60_000): RateLimiter {
  let windowStart = 0;
  let counts = new Map<string, number>();
  return async (key) => {
    if (Date.now() - windowStart >= periodMs) {
      windowStart = Date.now();
      counts = new Map();
    }
    const used = (counts.get(key) ?? 0) + 1;
    counts.set(key, used);
    return used <= limit;
  };
}
