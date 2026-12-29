import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { frozen, opponents, outcome, readPicks, V1_FILE } from "../../scripts/jokebench-lib.ts";

describe("JokeBench version 1", () => {
  // The file is private, so it is missing from a copy made from GitHub.
  it.skipIf(!existsSync(V1_FILE))("is still exactly as it was frozen", () => {
    expect(createHash("sha256").update(readFileSync(V1_FILE)).digest("hex")).toBe("53718398eac1a274c15b69de6ce7576069e035b1df296dfbfc92d47bb0096171");
    const v1 = frozen()!;
    expect([v1.models.length, opponents(v1).length, v1.subjects.length]).toEqual([219, 50, 100]);
    for (const m of v1.models) expect(m.jokes.length).toBe(100);
  });
  it("makes repeated or broken jokes lose unseen, and waits for the judge otherwise", () => {
    const fine = { lost: false }, lost = { lost: true };
    expect(outcome(fine, fine, "a")).toEqual({ a: 1, b: 0 });
    expect(outcome(fine, fine, "b")).toEqual({ a: 0, b: 1 });
    expect(outcome(fine, fine, undefined)).toBeNull();
    expect(outcome(lost, fine, undefined)).toEqual({ a: 0, b: 1 });
    expect(outcome(fine, lost, undefined)).toEqual({ a: 1, b: 0 });
    expect(outcome(lost, lost, undefined)).toEqual({ a: 0, b: 0 });
  });
  it("accepts only a complete answer from the judge", () => {
    expect(readPicks('Sure: {"funnier": [1, 2]}', 2)).toEqual([1, 2]);
    for (const bad of ['{"funnier": [1]}', '{"funnier": [1, 3]}', "none"]) expect(readPicks(bad, 2)).toBeNull();
  });
});
