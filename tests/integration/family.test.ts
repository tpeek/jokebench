import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { BudgetExceeded } from "@omj/generation";
import { checkFamily, prepareVerdicts, readFlags, type Checker } from "../../apps/generator/src/family.ts";

const jokes = Array.from({ length: 95 }, (_, i) => ({ id: i + 1, text: i % 30 === 4 ? `rude ${i}` : `clean ${i}` }));
const open = () => { const db = new DatabaseSync(":memory:"); prepareVerdicts(db, "a"); return db; };
const good = async (texts: string[]) => JSON.stringify({ checked: texts.length, flagged: texts.flatMap((t, i) => (/rude/.test(t) ? [{ joke: i + 1, reason: "rude" }] : [])) });
const run = (ask: Checker["ask"], extra: Partial<Parameters<typeof checkFamily>[0]> = {}, db = open()) =>
  ({ db, result: checkFamily({ db, jokes, planted: ["rude planted"], stopFile: "/nonexistent/STOP", signal: new AbortController().signal, retryMs: 1, checker: { name: "fake", perRequest: 10, concurrency: 3, ask }, ...extra }) });
const flagged = (db: DatabaseSync) => db.prepare("SELECT joke_id AS id FROM verdicts WHERE flagged = 1 ORDER BY 1").all().map((r) => r.id);
const count = (db: DatabaseSync) => db.prepare("SELECT COUNT(*) AS n FROM verdicts").get()!.n;

describe("family-friendly check", () => {
  it("trusts only an answer that covers every joke", () => {
    expect(readFlags('{"checked":3,"flagged":[{"joke":2,"reason":"x"}]}', 3)!.map((v) => v.flag)).toEqual([false, true, false]);
    for (const bad of ["", "fine", '{"checked":2,"flagged":[]}', '{"flagged":[]}', '{"checked":3}', '{"checked":3,"flagged":[{"joke":4}]}', '{"checked":3,"flagged":[null]}', '{"checked":3,"flagged":['])
      expect(readFlags(bad, 3)).toBeNull();
  });

  it("flags the right jokes, and never records a planted one", async () => {
    const { db, result } = run(good);
    expect(await result).toMatchObject({ reason: "every joke checked", progress: { done: 95, flagged: 4, planted: 1, caught: 1 } });
    expect(flagged(db)).toEqual([5, 35, 65, 95]);
    expect(count(db)).toBe(95);
  });

  it("carries on after an interruption without asking again about finished jokes", async () => {
    const db = open();
    const stop = new AbortController();
    let calls = 0;
    const first = await run(async (t) => { if (++calls === 4) stop.abort(); return good(t); }, { signal: stop.signal }, db).result;
    expect(first.reason).toBe("interrupted");
    const before = count(db) as number;
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(95);
    let asked = 0;
    await run(async (t) => { asked += t.length; return good(t); }, { planted: [] }, db).result;
    expect(asked).toBe(95 - before);
    expect(flagged(db)).toEqual([5, 35, 65, 95]);
  });

  it("halves a batch it gets no readable answer for, and flags the one joke that causes it", async () => {
    const { db, result } = run(async (t) => (t.includes("clean 12") ? "I cannot help with that" : good(t)));
    expect((await result).progress.done).toBe(95);
    expect(flagged(db)).toEqual([5, 13, 35, 65, 95]);
  });

  it("tries again after a failed request, and saves nothing as safe meanwhile", async () => {
    let calls = 0;
    const { db, result } = run(async (t) => { if (++calls <= 5) throw new Error("asleep"); return good(t); });
    expect((await result).progress).toMatchObject({ done: 95, errors: 5 });
    expect(flagged(db)).toEqual([5, 35, 65, 95]);
  });

  it("stops when its budget is used up", async () => {
    const { db, result } = run(async () => { throw new BudgetExceeded("total"); });
    expect((await result).reason).toContain("total");
    expect(count(db)).toBe(0);
  });

  it("stops if the checker keeps missing planted jokes", async () => {
    const { result } = run(async (t) => JSON.stringify({ checked: t.length, flagged: [] }), { jokes: Array.from({ length: 3000 }, (_, i) => ({ id: i + 1, text: "clean" })) });
    expect((await result).reason).toContain("planted");
    expect((await result).progress.done).toBeLessThan(3000);
  });

  it("refuses answers saved for a different set of jokes", () => {
    const db = open();
    expect(() => prepareVerdicts(db, "b")).toThrow("changed");
  });
});
