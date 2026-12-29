import { describe, expect, it } from "vitest";
import { openDatabase } from "@omj/database/node";
import { ConceptLibrary } from "@omj/prompts";
import { Budget, BudgetedClient, OpenAICompatibleClient, type ChatClient, type PlanLimits } from "@omj/generation";
import { bulkPrompt, claudeSource, fillInBulk, paidSource, pickSubjects, readJokes, type BulkSource } from "../../apps/generator/src/bulk.ts";

const library = ConceptLibrary.load();
const run = (ask: BulkSource["ask"], target = 25, extra = {}) => {
  const db = openDatabase(":memory:");
  const result = fillInBulk({ db, library, target, seed: 1, stopFile: "/nonexistent/STOP", signal: new AbortController().signal, retryMs: 1, sources: [{ name: "fake", model: "fake/one", concurrency: 3, ask }], ...extra });
  return { db, result };
};
const answer = (seed: number) => Array.from({ length: 10 }, (_, i) => `${i + 1}. Why did number ${seed * 10 + i} cross the road? It was odd.`).join("\n");

describe("bulk writing", () => {
  it("picks the same subjects for the same seed, and pairs them in every other request", () => {
    expect(pickSubjects(7, library)).toEqual(pickSubjects(7, library));
    expect(pickSubjects(7, library).every((s) => s.second)).toBe(true);
    expect(pickSubjects(8, library).some((s) => s.second)).toBe(false);
    expect(bulkPrompt(pickSubjects(8, library))).toContain("\n10. ");
  });

  it("keeps usable numbered lines and drops the rest", () => {
    const subjects = pickSubjects(8, library);
    const read = readJokes(`Here are ten jokes:\n1. **Why did the kettle sing?** It was steamed.\n2. Ukulele\n3. Why did the clerk email joe@example.com? He was bored.\n99. Why is this number so high? Nobody knows.`, subjects);
    expect(read).toEqual([{ text: "Why did the kettle sing? It was steamed.", subject: subjects[0] }]);
  });

  it("stops exactly at the target and marks jokes as unchecked", async () => {
    const { db, result } = run(async (_, seed) => answer(seed));
    expect(await result).toEqual({ total: 25, reason: "target reached" });
    expect(db.prepare("SELECT COUNT(*) AS n, MAX(id) AS top, MIN(moderation_status) AS m FROM jokes").get()).toMatchObject({ n: 25, top: 25, m: "unchecked" });
  });

  it("stops one writer exactly at its own limit, counting earlier runs, while others carry on", async () => {
    const db = openDatabase(":memory:");
    const source = (name: string, offset: number, limit?: number): BulkSource => ({ name, model: `fake/${name}`, concurrency: 2, limit, ask: async (_, seed) => answer(seed + offset) });
    const go = (target: number, seed: number, sources: BulkSource[]) => fillInBulk({ db, library, target, seed, stopFile: "/nonexistent/STOP", signal: new AbortController().signal, sources });
    const count = () => db.prepare("SELECT COUNT(*) AS n FROM jokes WHERE model = 'fake/a'").get()!.n;
    await go(10, 1, [source("a", 0, 25)]);
    expect(await go(100, 1000, [source("a", 0, 25), source("b", 100_000)])).toEqual({ total: 100, reason: "target reached" });
    expect(count()).toBe(25);
    expect(await go(200, 5000, [source("a", 0, 25)])).toEqual({ total: 100, reason: "every writer reached its limit" });
  });

  it("never asks a paid service again once its cap is used up", async () => {
    let calls = 0;
    let spent = 0;
    const service = new OpenAICompatibleClient({
      provider: "openrouter", model: "m", baseUrl: "https://example.test/v1", price: { input: 1, output: 1 }, extraBody: { reasoning: { enabled: false } },
      fetch: async (_url, init) => {
        calls++;
        expect(JSON.parse(String(init!.body))).toMatchObject({ model: "m", reasoning: { enabled: false } });
        return Response.json({ choices: [{ message: { content: "1. A joke." }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.006 } });
      },
    });
    const budget = new Budget({ add: (_, usd) => void (spent += usd), total: () => spent }, { totalUsd: 0.01, dailyUsd: 0.01 });
    const source = paidSource("openrouter", new BudgetedClient(service, budget), 1);
    const ask = () => source.ask(pickSubjects(8, library, 50), 8, new AbortController().signal);
    await ask();
    expect(spent).toBe(0.006);
    expect(source.finished!()).toBe("");
    await expect(ask()).rejects.toThrow("Spending limit");
    expect(calls).toBe(1);
    expect(source.finished!()).toContain("cap");
    // With no other writer, the whole run ends instead of waiting for ever.
    const { result } = run(source.ask, 25, { sources: [source] });
    expect(await result).toEqual({ total: 0, reason: "every writer reached its limit" });
  });

  it("gives up on a writer that keeps failing, if asked to", async () => {
    let calls = 0;
    const { result } = run(async () => { calls++; throw new Error("HTTP 500"); }, 25, { giveUpAfter: 5 });
    expect(await result).toEqual({ total: 0, reason: "every writer reached its limit" });
    expect(calls).toBeLessThanOrEqual(8);
  });

  it("pauses Claude at the plan cap until the limit resets, and after a failure", async () => {
    let time = 1_000_000;
    let report: (l: PlanLimits) => void = () => {};
    let used = 0.2;
    let broken = false;
    const client: ChatClient = {
      id: "claude-cli/fake", provider: "claude-cli", maxCost: () => 0,
      async chat() {
        if (broken) throw new Error("limit reached");
        report({ five_hour: { utilization: used, resetsAt: 2_000_000 }, seven_day: { utilization: 0.1, resetsAt: 9_000_000 } });
        return { text: "1. A joke.", truncated: false, inputTokens: 1, outputTokens: 1, durationMs: 1, costUsd: 0 };
      },
    };
    const source = claudeSource("haiku", (onLimits) => ((report = onLimits), client), { fiveHour: 0.6, weekly: 0.6 }, 3, () => time);
    const ask = () => source.ask(pickSubjects(8, library, 50), 8, new AbortController().signal);
    expect(source.wait!().ms).toBe(0);
    expect(source.wait!().ms).toBeGreaterThan(0); // Only one request until the plan has been read.
    await ask();
    expect(source.wait!().ms).toBe(0);
    used = 0.6;
    await ask();
    expect(source.wait!()).toMatchObject({ ms: 1_060_000, why: expect.stringContaining("5-hour limit 60% full") });
    time = 2_060_000;
    expect(source.wait!().ms).toBe(0);
    broken = true;
    await expect(ask()).rejects.toThrow("limit reached");
    expect(source.wait!().ms).toBe(600_000);
  });

  it("skips exact copies, carries on after errors and stops when time is up", async () => {
    let calls = 0;
    const { result } = run(async () => {
      if (++calls % 2) throw new Error("asleep");
      await new Promise((r) => setTimeout(r, 1));
      return answer(1);
    }, 25, { maxRuntimeMs: 100 });
    expect(await result).toEqual({ total: 10, reason: "time is up" });
  });
});
