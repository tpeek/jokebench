import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "@omj/database/node";
import { LlmHumorJudge } from "@omj/evaluation";
import { hash32 } from "@omj/shared";
import { ClaudeCliClient } from "@omj/generation";
import { rateJokes } from "../../apps/generator/src/evaluate.ts";
import { rankBest, strengths } from "../../apps/generator/src/rank.ts";
import { collectionStats, exportSite } from "../../apps/generator/src/site.ts";
import { staticSource } from "../../apps/web/src/static.ts";

let directory: string;
beforeEach(() => void (directory = mkdtempSync(join(tmpdir(), "omj-site-"))));
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function database(jokes: number) {
  const db = openDatabase(":memory:");
  const insert = db.prepare("INSERT INTO jokes (text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at) VALUES (?, ?, 'animals', 'm', 's', '{}', 'safe', 't', 't')");
  for (let i = 1; i <= jokes; i++) insert.run(`Joke ${i}`, String(i));
  return db;
}

describe("static site", () => {
  it("serves every published joke about equally often, and no hidden one", async () => {
    const db = database(250);
    db.exec("UPDATE jokes SET status = 'hidden' WHERE id BETWEEN 120 AND 140");
    const out = join(directory, "data");
    expect(await exportSite(db, out)).toMatchObject({ published: 229, lastId: 250, demo: false });
    let reads = 0;
    const source = staticSource(async (path) => { reads++; return JSON.parse(readFileSync(join(out, path), "utf8")); });
    const counts = new Map<number, number>();
    for (let i = 0; i < 11_450; i++) { const { joke } = await source.random([1, 2]); counts.set(joke!.id, (counts.get(joke!.id) ?? 0) + 1); }
    expect(counts.size).toBe(227);
    for (const [id, n] of counts) { expect(id < 120 || id > 140).toBe(true); expect(n).toBeGreaterThan(15); expect(n).toBeLessThan(90); }
    expect(reads).toBe(5); // The manifest, the (empty) best list and three files of jokes.
    expect((await source.joke(250)).text).toBe("Joke 250");
    await expect(source.joke(130)).rejects.toThrow();
    await expect(source.joke(99_999)).rejects.toThrow();
    expect((await source.stats()).published).toBe(229);
  });
  it("shows the top rated tenth about half the time, and still shows the rest", async () => {
    const db = database(100);
    db.exec("INSERT INTO best SELECT 101 - id, id FROM jokes WHERE id > 90");
    const out = join(directory, "data");
    await exportSite(db, out);
    const source = staticSource(async (path) => JSON.parse(readFileSync(join(out, path), "utf8")));
    expect((await source.best()).map((j) => j.id)).toEqual([100, 99, 98, 97, 96, 95, 94, 93, 92, 91]);
    let top = 0;
    const seen = new Set<number>();
    for (let i = 0; i < 4000; i++) { const id = (await source.random([])).joke!.id; seen.add(id); top += Number(id > 90); }
    // Half from the best, plus a tenth of the other half by luck: 55%.
    expect(top / 4000).toBeGreaterThan(0.51);
    expect(top / 4000).toBeLessThan(0.59);
    expect(seen.size).toBe(100);
  });
  it("leaves old files alone when more jokes are added, and drops emptied ones", async () => {
    const db = database(150);
    const out = join(directory, "data");
    await exportSite(db, out);
    const first = readFileSync(join(out, "jokes/0.json"), "utf8");
    db.exec("UPDATE jokes SET status = 'removed' WHERE id > 100");
    await exportSite(db, out);
    expect(readFileSync(join(out, "jokes/0.json"), "utf8")).toBe(first);
    expect(existsSync(join(out, "jokes/1.json"))).toBe(false);
  });
  it("keeps other files in the data folder, and uses a given best list without hidden jokes", async () => {
    const db = database(10);
    db.exec("UPDATE jokes SET status = 'hidden' WHERE id = 4");
    const out = join(directory, "data");
    await exportSite(db, out);
    writeFileSync(join(out, "jokebench.json"), "{}");
    await exportSite(db, out, [7, 4, 2]);
    expect(readFileSync(join(out, "jokebench.json"), "utf8")).toBe("{}");
    expect(JSON.parse(readFileSync(join(out, "best.json"), "utf8"))).toEqual([[7, "Joke 7"], [2, "Joke 2"]]);
  });
  it("counts writers once however they were reached, and leaves hidden jokes out of the ratings", async () => {
    const db = database(300);
    db.exec("UPDATE jokes SET model = CASE WHEN id <= 100 THEN 'claude-cli/claude-haiku-5-5' WHEN id <= 200 THEN 'claude/claude-haiku-5-5' WHEN id = 201 THEN 'openrouter/x/rare:free' ELSE 'ollama/llama3.2:1b-instruct-q4_K_M' END");
    db.exec("UPDATE jokes SET status = 'hidden' WHERE id = 1");
    const file = join(directory, "ratings.sqlite"), ratings = new DatabaseSync(file);
    ratings.exec("CREATE TABLE short_ratings (joke_id INTEGER PRIMARY KEY, answers TEXT, score REAL); INSERT INTO short_ratings VALUES (1, '', 5), (2, '', 2.2), (150, '', 2.6), (202, '', 1)");
    ratings.close();
    const stats = collectionStats(db, file);
    expect(stats).toMatchObject({ models: 3, hidden: 1, writers: [{ name: "Claude Haiku 5.5", jokes: 199, rated: 2 }, { name: "Llama 3.2 1B", jokes: 99, rated: 1, average: 1 }] });
    expect(stats.writers[0]!.average).toBeCloseTo(2.4);
    expect(stats.ratings).toMatchObject({ rated: 3, steps: [{ from: 1, count: 1 }, { from: 2, count: 1 }, { from: 2.5, count: 1 }] });
    expect(collectionStats(db)).toMatchObject({ models: 3, ratings: null });
    const out = join(directory, "data");
    await exportSite(db, out, [], stats);
    expect(JSON.parse(readFileSync(join(out, "stats.json"), "utf8")).collection).toEqual(stats);
  });
  it("handles an empty collection and refuses to overwrite unrelated files", async () => {
    const out = join(directory, "data");
    await exportSite(database(0), out);
    expect((await staticSource(async (p) => JSON.parse(readFileSync(join(out, p), "utf8"))).random([])).joke).toBeNull();
    writeFileSync(join(directory, "precious.txt"), "x");
    await expect(exportSite(database(1), directory)).rejects.toThrow("left alone");
    expect(existsSync(join(directory, "precious.txt"))).toBe(true);
  });
});

describe("automatic rating", () => {
  const judge = (answers: string[]) => new LlmHumorJudge({ id: "m", provider: "m", maxCost: () => 0, chat: async () => ({ text: answers.shift() ?? "?", truncated: false, durationMs: 1, costUsd: 0 }) }, 0);
  it("turns ratings into a score from 0 to 1", async () => {
    const score = async (a: string) => (await judge([a]).evaluate("x")).humorScore;
    expect(await score('{"sense":1,"surprise":1,"funny":1}')).toBe(0);
    expect(await score('{"sense":5,"surprise":5,"funny":10}')).toBeCloseTo(1);
    await expect(judge(['{"sense":9,"surprise":1,"funny":1}']).evaluate("x")).rejects.toThrow("unreadable");
  });
  it("rates each joke once, skips unreadable answers, and stops if they keep coming", async () => {
    const db = database(10);
    const good = '{"sense":3,"surprise":3,"funny":5}';
    expect(await rateJokes(db, judge([good, "?", good]), { limit: 3 })).toEqual({ rated: 2, failed: 1, stopped: null });
    expect(db.prepare("SELECT COUNT(*) AS n FROM jokes WHERE humor_score IS NOT NULL").get()!.n).toBe(2);
    const again = await rateJokes(db, judge([good]));
    expect(again).toMatchObject({ rated: 1, failed: 5 });
    expect(again.stopped).toContain("unreadable");
    expect(db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT joke_id) AS d FROM evaluations").get()).toEqual({ n: 3, d: 3 });
  });
});

describe("head-to-head ranking", () => {
  // The database helper's texts differ by joke; the judge looks its answer up by text.
  const setup = (count: number, answer: (a: number, b: number) => 1 | 2) => {
    const db = database(count);
    // Scores in coarse steps, like a real judge's: lots of ties.
    db.exec("UPDATE jokes SET humor_score = (id / 20) * 0.1");
    const ids = new Map(db.prepare("SELECT id, text FROM jokes").all().map((r) => [r.text as string, r.id as number]));
    const asked: [number, number][] = [];
    const compare = async (a: string, b: string) => (asked.push([ids.get(a)!, ids.get(b)!]), answer(ids.get(a)!, ids.get(b)!));
    return { db, asked, judge: { id: "j", compare } };
  };
  const best = (db: ReturnType<typeof database>) => db.prepare("SELECT joke_id AS id FROM best ORDER BY rank").all().map((r) => r.id as number);

  it("finds the best of the top scorers", async () => {
    const { db, asked, judge } = setup(99, (a, b) => (a > b ? 1 : 2));
    expect(await rankBest(db, judge)).toMatchObject({ best: 10, contenders: 30, failed: 0, stopped: null });
    const found = best(db);
    expect(found.slice(0, 3)).toEqual([99, 98, 97]);
    expect(found.filter((id) => id >= 88).length).toBe(10);
    // Every pair is asked about exactly twice, once each way round.
    expect(new Set(asked.map(String)).size).toBe(asked.length);
    expect(new Set(asked.map(([a, b]) => (a < b ? `${a}:${b}` : `${b}:${a}`))).size).toBe(asked.length / 2);
  });
  it("publishes no list from a judge that goes by position", async () => {
    const { db, asked, judge } = setup(99, () => 2);
    const { best: places, stopped } = await rankBest(db, judge);
    expect(places).toBe(0);
    expect(stopped).toContain("same winner in both orders only 0 of");
    expect(best(db)).toEqual([]);
    expect(asked.length).toBeLessThan(100); // It gives up early.
  });
  it("asks the same questions and gets the same list when several run at once", async () => {
    const lists = [];
    for (const concurrency of [1, 4]) {
      const { db, judge, asked } = setup(99, (a, b) => (a > b ? 1 : 2));
      await rankBest(db, judge, { concurrency });
      lists.push([best(db), asked.map(String).sort()]);
    }
    expect(lists[1]).toEqual(lists[0]);
  });
  it("publishes no list from a judge that guesses, even if it sticks to its guesses", async () => {
    const { db, judge } = setup(99, (a, b) => {
      const [low, high] = a < b ? [a, b] : [b, a];
      const winner = hash32(`guess:${low}:${high}`) % 2 === 0 ? low : high;
      return winner === a ? 1 : 2;
    });
    expect((await rankBest(db, judge)).stopped).toContain("do not fit together");
    expect(best(db)).toEqual([]);
  });
  it("cancels out a lean towards the second joke, however strong", async () => {
    const { db, judge } = setup(99, () => 2);
    const number = new Map(db.prepare("SELECT id, text FROM jokes").all().map((r) => [r.text as string, r.id as number]));
    const lean = async (a: string, b: string) => (number.get(a)! - number.get(b)!) / 50 - 8;
    expect((await rankBest(db, { ...judge, lean })).stopped).toBeNull();
    expect(best(db).slice(0, 3)).toEqual([99, 98, 97]);
  });
  it("can stop after fewer rounds and go on later without repeating itself", async () => {
    const { db, judge, asked } = setup(99, (a, b) => (a > b ? 1 : 2));
    await rankBest(db, judge, { maxRounds: 3 });
    expect(asked.length).toBe(90); // 15 pairs a round, in both orders.
    expect((await rankBest(db, judge, { maxRounds: 3 })).compared).toBe(0);
    expect((await rankBest(db, judge)).compared).toBeGreaterThan(0);
    expect(new Set(asked.map(String)).size).toBe(asked.length);
  });
  it("puts up with a judge that is sometimes unsure", async () => {
    // Close calls go to whichever joke comes second.
    const { db, judge } = setup(99, (a, b) => (Math.abs(a - b) <= 2 ? 2 : a > b ? 1 : 2));
    expect((await rankBest(db, judge)).stopped).toBeNull();
    expect(best(db).filter((id) => id >= 85).length).toBeGreaterThanOrEqual(9);
  });
  it("keeps verdicts, so a repeat run asks nothing and an interrupted one carries on", async () => {
    const { db, asked, judge } = setup(99, (a, b) => (a > b ? 1 : 2));
    let left = 40;
    const flaky = { id: "j", compare: async (a: string, b: string) => { if (left-- <= 0) throw new Error("down"); return judge.compare(a, b); } };
    expect(await rankBest(db, flaky)).toMatchObject({ compared: 20, failed: 5, stopped: "down" });
    expect(best(db)).toEqual([]);
    await rankBest(db, judge);
    const total = asked.length;
    expect(new Set(asked.map(String)).size).toBe(total);
    expect((await rankBest(db, judge)).compared).toBe(0);
    expect(asked.length).toBe(total);
    expect(best(db)[0]).toBe(99);
  });
  it("copes with one joke or none, and values strong opponents", async () => {
    for (const n of [0, 1]) {
      const { db, judge } = setup(n, () => 1);
      expect(await rankBest(db, judge)).toMatchObject({ best: n, compared: 0 });
    }
    const s = strengths([1, 2, 3, 4], [{ first: 1, second: 2, winner: 1 }, { first: 2, second: 3, winner: 2 }, { first: 3, second: 4, winner: 3 }]);
    expect(s.get(1)!).toBeGreaterThan(s.get(2)!);
    expect(s.get(2)!).toBeGreaterThan(s.get(3)!);
  });
});

describe("Claude command line", () => {
  // A stand-in program that records how it was called and prints a canned answer.
  const fake = (answer: object | string, code = 0) => {
    const command = join(directory, "claude");
    const text = typeof answer === "string" ? answer : JSON.stringify(answer);
    writeFileSync(command, `#!/usr/bin/env node
let input = ""; process.stdin.on("data", (d) => (input += d)).on("end", () => {
  require("fs").writeFileSync(${JSON.stringify(join(directory, "call.json"))}, JSON.stringify({ args: process.argv.slice(2), input, nested: process.env.CLAUDECODE }));
  process.stdout.write(${JSON.stringify(text)}); process.exitCode = ${code};
});`);
    chmodSync(command, 0o755);
    return new ClaudeCliClient({ model: "haiku", command, maxUsdPerCall: 0.03 });
  };
  const ask = { messages: [{ role: "system" as const, content: "Be funny." }, { role: "user" as const, content: "Go; $(rm -rf x)" }], temperature: 1, maxTokens: 10 };
  const ok = { is_error: false, subtype: "success", result: "A joke.", stop_reason: "end_turn", total_cost_usd: 0.002, usage: { input_tokens: 5, output_tokens: 7, cache_creation_input_tokens: 100, cache_read_input_tokens: 10 } };

  it("sends the prompt on standard input with tools off, and reads usage", async () => {
    expect(await fake(ok).chat(ask)).toMatchObject({ text: "A joke.", truncated: false, inputTokens: 115, outputTokens: 7, costUsd: 0.002 });
    const call = JSON.parse(readFileSync(join(directory, "call.json"), "utf8"));
    expect(call.input).toBe("Go; $(rm -rf x)");
    expect(call.nested).toBeUndefined();
    expect(call.args[call.args.indexOf("--tools") + 1]).toBe("");
    expect(call.args[call.args.indexOf("--system-prompt") + 1]).toBe("Be funny.");
    expect(call.args[call.args.indexOf("--max-budget-usd") + 1]).toBe("0.03");
  });
  it("does not retry login or limit problems", async () => {
    const error = await fake({ ...ok, is_error: true, result: "Not logged in", total_cost_usd: 0 }, 1).chat(ask).catch((e) => e);
    expect(error.message).toContain("Not logged in");
    expect(error.options).toEqual({ retryable: false, maybeBilled: false });
  });
  it("explains a missing program", async () => {
    await expect(new ClaudeCliClient({ model: "haiku", command: join(directory, "nope"), maxUsdPerCall: 1 }).chat(ask)).rejects.toThrow("Install Claude Code");
  });
});
