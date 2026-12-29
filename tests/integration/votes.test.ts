import { beforeEach, describe, expect, it } from "vitest";
import { isLocal, openVotes } from "../../apps/votes/src/local.ts";
import { REPORT_REASONS } from "@omj/shared";
import { handleVote, REASONS } from "../../apps/votes/src/vote.ts";

const SITE = "https://jokes.example", ANN = "11111111-1111-4111-8111-111111111111", BOB = "22222222-2222-4222-8222-222222222222";
let db: ReturnType<typeof openVotes>;
beforeEach(() => void (db = openVotes(":memory:")));

const send = (body: unknown, { origin = SITE, method = "POST", withinLimit = true } = {}) =>
  handleVote(new Request("https://votes.example/", { method, headers: { origin }, ...(method === "POST" && { body: typeof body === "string" ? body : JSON.stringify(body) }) }), { db, allowed: (o) => o === SITE, withinLimit: async () => withinLimit });
const saved = () => db.sqlite.prepare("SELECT joke_id AS joke, visitor, value FROM votes ORDER BY joke_id, visitor").all().map((r) => ({ ...r }));

describe("votes", () => {
  it("keeps one vote a visitor on each joke, which can be changed or taken back", async () => {
    for (const [joke, visitor, value] of [[7, ANN, 1], [7, BOB, 1], [8, ANN, -1], [7, ANN, 1], [7, ANN, -1]]) expect((await send({ joke, visitor, value })).status).toBe(200);
    expect(saved()).toEqual([{ joke: 7, visitor: ANN, value: -1 }, { joke: 7, visitor: BOB, value: 1 }, { joke: 8, visitor: ANN, value: -1 }]);
    await send({ joke: 7, visitor: ANN, value: 0 });
    expect(saved()).toHaveLength(2);
  });
  it("refuses anything that is not a vote", async () => {
    const good = { joke: 7, visitor: ANN, value: 1 };
    for (const bad of ["", "null", "[]", "{", { ...good, joke: 0 }, { ...good, joke: 1.5 }, { ...good, joke: "7" }, { ...good, joke: 1e9 }, { ...good, value: 2 }, { ...good, value: "1" }, { ...good, visitor: "x" }, { ...good, more: "x".repeat(300) }]) {
      expect((await send(bad)).status).toBe(400);
    }
    expect((await send(null, { method: "GET" })).status).toBe(405);
    expect(saved()).toEqual([]);
  });
  it("keeps one report a visitor on each joke, apart from their vote", async () => {
    expect(REASONS).toEqual([...REPORT_REASONS]);
    for (const [visitor, report] of [[ANN, "offensive"], [BOB, "offensive"], [ANN, "not_family_friendly"]]) expect((await send({ joke: 7, visitor, report })).status).toBe(200);
    expect(db.sqlite.prepare("SELECT joke_id AS joke, visitor, reason FROM reports ORDER BY visitor").all().map((r) => ({ ...r }))).toEqual([{ joke: 7, visitor: ANN, reason: "not_family_friendly" }, { joke: 7, visitor: BOB, reason: "offensive" }]);
    for (const bad of [{ report: "nonsense" }, { report: 1 }, { report: "offensive", value: 1 }, {}]) expect((await send({ joke: 7, visitor: ANN, ...bad })).status).toBe(400);
    expect(saved()).toEqual([]);
  });
  it("only takes votes from the website, and not too many at once", async () => {
    const good = { joke: 7, visitor: ANN, value: 1 };
    expect((await send(good, { origin: "https://evil.example" })).status).toBe(403);
    expect((await send(good, { origin: "" })).status).toBe(403);
    expect((await send(good, { withinLimit: false })).status).toBe(429);
    expect(saved()).toEqual([]);
    const preflight = await send(null, { method: "OPTIONS" });
    expect([preflight.status, preflight.headers.get("access-control-allow-origin")]).toEqual([204, SITE]);
    expect([isLocal("http://localhost:4174"), isLocal("http://localhost.evil.example"), isLocal("https://evil.example")]).toEqual([true, false, false]);
  });
});
