import { beforeEach, describe, expect, it } from "vitest";
import { randomJoke } from "@omj/database";
import { asSqlDatabase, openDatabase } from "@omj/database/node";
import { createApp, memoryLimiter, type Services } from "../../apps/api/src/app.ts";

let raw: ReturnType<typeof openDatabase>;
let app: ReturnType<typeof createApp>;
let ip: string;
const open = memoryLimiter(1e9);

function add(text: string, category = "animals") {
  raw.prepare("INSERT INTO jokes (text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at) VALUES (?, ?, ?, 'm', 's', '{}', 'safe', 't', 't')").run(text, text, category);
}
function start(limits: Partial<Services["limits"]> = {}) {
  app = createApp(() => ({ db: asSqlDatabase(raw), secret: "test-secret", clientIp: ip, secureCookies: false, limits: { read: open, vote: open, report: open, ...limits } }));
}
const get = async (path: string, cookie = "") => {
  const r = await app.request(path, { headers: { cookie } });
  return { status: r.status, body: (await r.json()) as any, headers: r.headers };
};
const post = async (path: string, body: unknown, cookie = "", headers = {}) => {
  const r = await app.request(path, { method: "POST", headers: { "content-type": "application/json", cookie, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any, cookie: r.headers.get("set-cookie")?.split(";")[0] ?? "" };
};

beforeEach(() => {
  raw = openDatabase(":memory:");
  ip = "203.0.113.1";
  for (let i = 1; i <= 20; i++) add(`Joke ${i}`);
  start();
});

describe("random jokes", () => {
  it("picks every joke about equally often", async () => {
    const counts = new Map<number, number>();
    const db = asSqlDatabase(raw);
    for (let i = 0; i < 4000; i++) { const { id } = (await randomJoke(db))!; counts.set(id, (counts.get(id) ?? 0) + 1); }
    expect(counts.size).toBe(20);
    // 200 expected each, standard deviation about 14.
    for (const n of counts.values()) expect(Math.abs(n - 200)).toBeLessThan(75);
  });
  it("skips excluded and hidden jokes, but still shows something once all are seen", async () => {
    raw.exec("UPDATE jokes SET status = 'hidden' WHERE id > 10");
    const exclude = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    for (let i = 0; i < 20; i++) expect((await get(`/api/jokes/random?exclude=${exclude}`)).body.joke.id).toBe(10);
    expect((await get(`/api/jokes/random?exclude=${[...exclude, 10]}`)).body.joke).not.toBeNull();
    expect((await get("/api/jokes/random")).body.published).toBe(10);
  });
  it("survives nonsense input and an empty database", async () => {
    expect((await get("/api/jokes/random?exclude=x,-1,,1e99,1;DROP")).status).toBe(200);
    raw = openDatabase(":memory:");
    start();
    expect((await get("/api/jokes/random")).body).toMatchObject({ joke: null, published: 0 });
  });
});

describe("voting", () => {
  it("adds, changes and removes one vote per visitor", async () => {
    const first = await post("/api/jokes/1/vote", { value: 1 });
    expect(first.body).toMatchObject({ likes: 1, dislikes: 0, myVote: 1 });
    expect((await post("/api/jokes/1/vote", { value: 1 }, first.cookie)).body).toMatchObject({ likes: 1, dislikes: 0 });
    expect((await get("/api/jokes/1", first.cookie)).body.myVote).toBe(1);
    expect((await get("/api/jokes/1")).body.myVote).toBe(0);
    expect((await post("/api/jokes/1/vote", { value: -1 }, first.cookie)).body).toMatchObject({ likes: 0, dislikes: 1, myVote: -1 });
    expect((await post("/api/jokes/1/vote", { value: 0 }, first.cookie)).body).toMatchObject({ likes: 0, dislikes: 0, myVote: 0 });
    expect(raw.prepare("SELECT value FROM counters WHERE name IN ('likes','dislikes')").all().map((r) => r.value)).toEqual([0, 0]);
  });
  it("ignores a forged visitor cookie", async () => {
    const { cookie } = await post("/api/jokes/1/vote", { value: 1 });
    const forged = cookie.replace(/=./, "=x");
    expect((await get("/api/jokes/1", forged)).body.myVote).toBe(0);
  });
  it.each([{ value: 2 }, { value: "1" }, {}, "not json"])("rejects %j", async (body) => expect((await post("/api/jokes/1/vote", body)).status).toBe(400));
  it("handles missing and hidden jokes", async () => {
    raw.exec("UPDATE jokes SET status = 'removed' WHERE id = 2");
    for (const id of [2, 999]) {
      expect((await post(`/api/jokes/${id}/vote`, { value: 1 })).status).toBe(404);
      expect((await get(`/api/jokes/${id}`)).status).toBe(404);
    }
    expect(raw.prepare("SELECT COUNT(*) AS n FROM votes").get()!.n).toBe(0);
  });
  it("refuses other sites and limits bursts", async () => {
    expect((await post("/api/jokes/1/vote", { value: 1 }, "", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    start({ vote: memoryLimiter(2) });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await post("/api/jokes/1/vote", { value: 1 })).status);
    expect(codes).toEqual([200, 200, 429]);
  });
});

describe("leaderboard and statistics", () => {
  it("ranks by confidence, not by raw percentage", async () => {
    const vote = (id: number, likes: number, dislikes: number) => Promise.all([...Array(likes).fill(1), ...Array(dislikes).fill(-1)].map((value) => post(`/api/jokes/${id}/vote`, { value })));
    await vote(1, 2, 0);
    await vote(2, 30, 3);
    await vote(3, 0, 4);
    const { jokes } = (await get("/api/jokes/top")).body;
    expect(jokes.map((j: any) => j.id)).toEqual([2, 1]);
    expect((await get("/api/stats")).body).toMatchObject({ published: 20, likes: 32, dislikes: 7, categories: [{ name: "animals", count: 20 }] });
  });
});

describe("reports", () => {
  it("hides a joke after reports from three networks, not from one person", async () => {
    for (let i = 0; i < 5; i++) expect((await post("/api/jokes/1/report", { reason: "offensive" })).status).toBe(201);
    expect((await get("/api/jokes/1")).status).toBe(200);
    for (const other of ["203.0.113.2", "203.0.113.3"]) { ip = other; await post("/api/jokes/1/report", { reason: "offensive" }); }
    expect((await get("/api/jokes/1")).status).toBe(404);
    expect(JSON.stringify(raw.prepare("SELECT * FROM reports").all())).not.toContain("203.0.113");
  });
  it("needs a known reason", async () => expect((await post("/api/jokes/1/report", { reason: "x" })).status).toBe(400));
});

