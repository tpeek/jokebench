import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve, type HttpBindings } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { asSqlDatabase, openDatabase } from "@omj/database/node";
import { createApp, memoryLimiter } from "./app.ts";

// Local server for development and tests. It accepts connections from this machine only.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const database = resolve(root, process.env.DATABASE ?? "data/local/mock.sqlite");
const port = Number(process.env.PORT ?? 8787);
const db = asSqlDatabase(openDatabase(database));
const secret = localSecret();
// End-to-end tests send far more votes per minute than a person would.
const scale = process.env.RELAXED_LIMITS === "1" ? 1_000 : 1;
const limits = { read: memoryLimiter(300 * scale), vote: memoryLimiter(40 * scale), report: memoryLimiter(5 * scale) };

const app = createApp<HttpBindings>((c) => ({
  db, secret, limits,
  clientIp: c.env.incoming.socket.remoteAddress ?? "unknown",
  secureCookies: false,
}));
const dist = resolve(root, "apps/web/dist-live");
app.use("*", serveStatic({ root: dist }));
app.get("*", (c) => c.html(readFileSync(resolve(dist, "index.html"), "utf8")));

serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => console.log(`http://localhost:${port} serving ${database}`));

/** Kept in a git-ignored file so that votes survive a restart. */
function localSecret(): string {
  const path = resolve(root, "data/local/visitor-secret");
  if (!existsSync(path)) {
    mkdirSync(resolve(root, "data/local"), { recursive: true });
    writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600 });
  }
  return readFileSync(path, "utf8");
}
