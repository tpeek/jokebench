import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DuplicateIndex, LexicalEmbedder, type DuplicateJudge, type Embedder } from "@omj/deduplication";
import { Budget, BudgetedClient, LlmJokeGenerator, MockJokeGenerator, ProviderError, unitTestClient } from "./helpers.ts";
import { MockModerator, ModerationUnavailable, type Moderator } from "@omj/moderation";
import { ConceptLibrary } from "@omj/prompts";
import type { JokeGenerator } from "@omj/shared";
import { parseConfig } from "../../apps/generator/src/config.ts";
import { Pipeline } from "../../apps/generator/src/pipeline.ts";
import { openStore } from "../../apps/generator/src/setup.ts";
import type { Origin, WorkerStore } from "../../apps/generator/src/store.ts";
import { Worker, type WorkerOptions } from "../../apps/generator/src/worker.ts";

const library = ConceptLibrary.load();
const directories: string[] = [];
afterEach(() => { for (const d of directories.splice(0)) rmSync(d, { recursive: true, force: true }); });
function temporary() {
  const d = mkdtempSync(join(tmpdir(), "omj-"));
  directories.push(d);
  return d;
}

interface Parts { generator?: JokeGenerator; moderator?: Moderator; embedder?: Embedder; judge?: DuplicateJudge; config?: object; options?: Partial<WorkerOptions>; store?: WorkerStore }
function setup(parts: Parts = {}) {
  const config = parseConfig({
    kind: "mock", database: ":memory:", models: [{ provider: "mock" }], moderation: { primary: { provider: "mock" } }, embeddings: { provider: "lexical" },
    batchSize: 5, workers: 4, retries: 1, ...parts.config,
  });
  const store = parts.store ?? openStore(config);
  const pipeline = new Pipeline({ store, index: new DuplicateIndex(store.db, config.thresholds), moderator: parts.moderator ?? new MockModerator(), embedder: parts.embedder ?? new LexicalEmbedder(), judge: parts.judge, retries: 0 });
  const models = [{ generator: parts.generator ?? new MockJokeGenerator(library), weight: 1, temperature: 1, maxTokens: 100 }];
  const worker = () => new Worker({ config, store, pipeline, models, library, retrySleep: async () => {}, ...parts.options });
  const get = (sql: string) => Object.values(store.db.prepare(sql).get()!)[0] as number;
  return { config, store, pipeline, worker, get };
}
const origin: Origin = { attemptId: 1, model: "m", strategy: "generic", category: "animals", meta: {}, createdAt: "2026-01-01T00:00:00Z" };
const fixed = (candidates: string[]): JokeGenerator => ({ id: "fixed", generate: async () => ({ candidates, truncated: false, durationMs: 1, costUsd: 0 }) });

describe("pipeline", () => {
  it("publishes a good joke and turns down each kind of bad one", async () => {
    const { pipeline, get } = setup();
    const verify = async (t: string) => (await pipeline.verify(t, origin)).outcome;
    expect(await verify("Why did the owl bring a ladder to the library?\nIt heard the stories were on another level.")).toBe("accepted");
    expect(await verify("why did the owl bring a ladder to the library? It heard the stories were on another level")).toBe("structure");
    expect(await verify("WHY did the owl bring a ladder to the library?? It heard the stories were on another level!")).toBe("exact");
    expect(await verify("Why did the owl bring a ladder to a library?\nIt heard the stories were on another level.")).toBe("near");
    expect(await verify("My toaster swears. It says shit every morning at seven.")).toBe("moderation");
    expect(await verify("The walrus ordered a whiskey and paid for it in clams.")).toBe("quarantined");
    expect(get("SELECT COUNT(*) FROM jokes")).toBe(1);
  });

  it("lets only one of many simultaneous copies through", async () => {
    const { pipeline, get } = setup();
    const results = await Promise.all(Array.from({ length: 20 }, () => pipeline.verify("A penguin opened a bank. Every account was frozen.", origin)));
    expect(results.filter((r) => r.outcome === "accepted")).toHaveLength(1);
    expect(get("SELECT COUNT(*) FROM jokes")).toBe(1);
  });

  // Vectors chosen by hand, so the semantic stage can be tested without a model.
  const handmade = (angle: Record<string, number>): Embedder => ({
    id: "lexical-hash-v1",
    embed: async (texts) => texts.map((t, i) => {
      const v = new Float32Array(256);
      const a = i === 0 ? angle[t.split(" ")[0]!]! : Math.PI * Number(t.length % 7 === 0) / 2 + t.length;
      v[0] = Math.cos(a); v[1] = Math.sin(a);
      return v;
    }),
  });
  const embedder = handmade({ Penguins: 0, Otters: 0.2, Llamas: 0.5, Yaks: 1.5 });
  const penguins = "Penguins never pay by card because their accounts are frozen.";
  const otters = "Otters borrow money quietly, then float the loan for weeks.";
  const llamas = "Llamas make terrible bankers, but they always spit out the change promptly.";
  it("rejects the same idea, asks the judge when unsure, and accepts the rest", async () => {
    const asked: string[] = [];
    const judge = (same: boolean | null): DuplicateJudge => ({ sameJoke: async (a) => { asked.push(a); return { same, costUsd: 0 }; } });
    const run = async (same: boolean | null) => {
      const { pipeline } = setup({ embedder, judge: judge(same) });
      const out = [];
      for (const t of [penguins, otters, llamas, "Yaks invented the haircut, and then immediately cancelled the appointment."]) out.push((await pipeline.verify(t, origin)).outcome);
      return out;
    };
    expect(await run(false)).toEqual(["accepted", "semantic", "accepted", "accepted"]);
    expect(await run(true)).toEqual(["accepted", "semantic", "semantic", "accepted"]);
    expect(await run(null)).toEqual(["accepted", "semantic", "quarantined", "accepted"]);
    expect(new Set(asked)).toEqual(new Set([llamas]));
  });
  it("refuses to mix embedding models", () => {
    const { store, config } = setup();
    const index = new DuplicateIndex(store.db, config.thresholds);
    index.claimEmbedder("a");
    expect(() => index.claimEmbedder("b")).toThrow("--reindex");
  });
});

describe("worker", () => {
  it("reaches its target exactly, with statistics that add up", async () => {
    const { store, worker, get, config } = setup();
    const { reason, job } = await worker().run(store.createJob(config, 1, 150));
    expect([reason, job.status, job.accepted]).toEqual(["target_reached", "completed", 150]);
    expect(get("SELECT COUNT(*) FROM jokes")).toBe(150);
    expect(get("SELECT value FROM counters WHERE name = 'published'")).toBe(150);
    expect(get("SELECT SUM(accepted) FROM generation_hourly")).toBe(150);
    expect(get("SELECT SUM(candidates) - SUM(accepted + structure + exact + moderation + near + semantic + quarantined + held) FROM generation_hourly")).toBe(0);
    expect(get("SELECT COUNT(*) FROM attempts WHERE status = 'started'")).toBe(0);
  });

  it("resumes after a crash, redoing what was in flight", async () => {
    const database = join(temporary(), "jokes.sqlite");
    const first = setup({ config: { database } });
    const job = first.store.createJob(first.config, 7, 60);
    let calls = 0;
    const mock = new MockJokeGenerator(library);
    const crashing = setup({ store: first.store, config: { database }, generator: { id: mock.id, generate: (r) => { if (++calls === 10) throw new Error("power cut"); return mock.generate(r); } } });
    const w = crashing.worker();
    // Simulate the process dying: the attempt stays 'started' and the lease runs out.
    crashing.store.failAttempt = () => { throw new Error("power cut"); };
    await expect(w.run(job)).rejects.toThrow("power cut");
    const halfway = crashing.store.job(job.id)!;
    expect(halfway.accepted).toBeGreaterThan(0);
    expect(halfway.accepted).toBeLessThan(60);
    expect(first.get("SELECT COUNT(*) FROM attempts WHERE status = 'started'")).toBeGreaterThan(0);
    first.store.db.close();

    const second = setup({ config: { database } });
    const { reason, job: end } = await second.worker().run(second.store.latestUnfinishedJob()!);
    expect([reason, end.accepted]).toEqual(["target_reached", 60]);
    expect(second.get("SELECT COUNT(*) FROM jokes")).toBe(60);
    expect(second.get("SELECT COUNT(*) FROM attempts WHERE status = 'started'")).toBe(0);
    expect(second.get("SELECT MAX(tries) FROM attempts")).toBe(2);
  });

  it("does not let two processes run one job", async () => {
    const database = join(temporary(), "jokes.sqlite");
    const a = setup({ config: { database } });
    const b = setup({ config: { database } });
    const job = a.store.createJob(a.config, 1, 40);
    const running = a.worker().run(job);
    await expect(b.worker().run(job)).rejects.toThrow("another process");
    expect((await running).reason).toBe("target_reached");
  });

  it("holds candidates and stops while moderation is down, then publishes them later", async () => {
    const jokes = ["A penguin opened a bank. Every account was frozen.", "My umbrella quit. It said the job was too draining."];
    let up = false;
    const moderator: Moderator = { id: "m", moderate: async (jokes) => { if (!up) throw new ModerationUnavailable("down"); return jokes.map(() => ({ decision: "safe" as const, reason: "" })); } };
    const s = setup({ generator: fixed(jokes), moderator, config: { workers: 1 } });
    const { reason, job } = await s.worker().run(s.store.createJob(s.config, 1, 2));
    expect([reason, job.status, job.accepted]).toEqual(["moderation_unavailable", "paused", 0]);
    expect(s.get("SELECT COUNT(*) FROM jokes")).toBe(0);
    expect(s.store.heldCandidates()).toHaveLength(2);
    up = true;
    const resumed = await s.worker().run(job);
    expect([resumed.reason, resumed.job.accepted]).toEqual(["target_reached", 2]);
    expect(s.store.heldCandidates()).toHaveLength(0);
    expect(s.get("SELECT SUM(held) FROM generation_hourly")).toBe(0);
    expect(s.get("SELECT SUM(candidates) FROM generation_hourly")).toBe(2);
  });

  it("stops after repeated provider failures", async () => {
    const s = setup({ generator: { id: "broken", generate: async () => { throw new ProviderError("down", { retryable: true }); } }, config: { workers: 1 } });
    const { reason } = await s.worker().run(s.store.createJob(s.config, 1, 10));
    expect(reason).toBe("provider_failures");
    expect(s.get("SELECT COUNT(*) FROM attempts WHERE status = 'failed'")).toBe(5);
  });

  it("stops when nearly everything is rejected", async () => {
    const s = setup({ generator: fixed(["Nope."]), config: { workers: 1, stopWhen: { rejectionWindow: 20 } } });
    expect((await s.worker().run(s.store.createJob(s.config, 1, 10))).reason).toBe("rejection_rate");
  });

  it("stops at the approved milestone until it is raised", async () => {
    const s = setup({ config: { approvedMilestone: 30 } });
    const { reason, job } = await s.worker().run(s.store.createJob(s.config, 1, 50));
    expect([reason, s.store.published(), job.status]).toEqual(["milestone_reached", 30, "paused"]);
  });

  it("stops before overspending, and records every cent", async () => {
    const s = setup();
    const budget = new Budget(s.store, { totalUsd: 0.1, dailyUsd: 1 });
    const generator = new LlmJokeGenerator(new BudgetedClient(unitTestClient(0.01), budget));
    const paid = setup({ store: s.store, generator, config: { batchSize: 1, strategies: { generic: 1 }, stopWhen: { rejectionWindow: 1000 } } });
    const { reason, job } = await paid.worker().run(s.store.createJob(s.config, 1, 1000));
    expect(reason).toBe("total_budget");
    expect(job.cost_usd).toBeCloseTo(0.1);
    expect(s.store.total({})).toBeCloseTo(0.1);
  });

  it("obeys the emergency stop file", async () => {
    const stopFile = join(temporary(), "STOP");
    writeFileSync(stopFile, "");
    const s = setup({ options: { stopFile } });
    const { reason } = await s.worker().run(s.store.createJob(s.config, 1, 10));
    expect([reason, s.store.published()]).toEqual(["emergency_stop", 0]);
  });

  it("keeps mock and real jokes apart", () => {
    const { store } = setup();
    expect(() => store.claimKind("real")).toThrow("holds mock jokes");
  });
});
