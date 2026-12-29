import { describe, expect, it } from "vitest";
import { RepeatFinder, secondColumn, tellingWords } from "../../apps/generator/src/repeats.ts";

describe("finding repeated jokes", () => {
  const ordinary = ["The cat sat on the sofa all day.", "My dog ate the sofa and the homework.", "The cat and the dog share one sofa.", "A teacher lost the homework on a bus."];
  const golfer = "Why did the golfer bring two pairs of pants? In case he got a hole in one.";
  const finder = (texts: string[]) => {
    const f = new RepeatFinder(texts);
    for (const text of [...ordinary, golfer]) f.learn(text);
    return f;
  };
  it("compares words without small ones, apostrophes or plurals", () => {
    expect([...tellingWords("Why don't the Cats' glasses pass?")]).toEqual(["cat", "glasse", "pass"]);
  });
  it("finds a joke told in nearly the same words, and not one that only shares a few", () => {
    const f = finder(["Why did the golfer pack two pairs of pants? He got a hole in one!", "My cat owns the sofa now."]);
    const found = f.search([golfer, ...ordinary].map((text, i) => ({ key: String(i), text })), { keep: 3, least: 0.45 });
    expect(found.map((m) => [m.joke, m.key])).toEqual([[0, "0"]]);
    expect(found[0]!.score).toBeGreaterThan(0.7);
    expect(found[0]!.score).toBeLessThanOrEqual(1);
  });
  it("keeps only the closest ones, best first, and respects what is allowed", () => {
    const f = finder([golfer]);
    const existing = [{ key: "far", text: "The golfer wore pants to case the hole and the bank and the museum." }, { key: "same", text: golfer }, { key: "near", text: `${golfer} Ha ha, really.` }];
    expect(f.search(existing, { keep: 2, least: 0.1 }).map((m) => m.key)).toEqual(["same", "near"]);
    expect(f.search(existing, { keep: 2, least: 0.1, allowed: (_, key) => key !== "same" }).map((m) => m.key)).toEqual(["near", "far"]);
  });
  it("reads the list of known jokes", () => {
    expect([...secondColumn('"ID","Joke"\n1,"She said ""hi"", twice."\r\n2,Plain one\n')]).toEqual(['She said "hi", twice.', "Plain one"]);
  });
});
