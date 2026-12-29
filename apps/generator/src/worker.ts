import { existsSync, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { BudgetExceeded, sleep, withRetry } from "@omj/generation";
import { buildPrompt, effectiveBatchSize, type ConceptLibrary } from "@omj/prompts";
import { Rng, hash32, type JokeGenerator, type Outcome, type Strategy } from "@omj/shared";
import type { GeneratorConfig } from "./config.ts";
import { PublishingClosed, type Pipeline, type Verified } from "./pipeline.ts";
import type { Job, Origin, WorkerStore } from "./store.ts";

export interface Model {
  generator: JokeGenerator;
  weight: number;
  temperature: number;
  maxTokens: number;
}
export type Log = (event: string, data?: Record<string, unknown>) => void;
export interface WorkerOptions {
  config: GeneratorConfig;
  store: WorkerStore;
  pipeline: Pipeline;
  models: Model[];
  library: ConceptLibrary;
  continuous?: boolean;
  maxRuntimeMs?: number;
  /** The run stops cleanly as soon as this file exists. */
  stopFile?: string;
  log?: Log;
  onProgress?: (accepted: number) => void;
  retrySleep?: (ms: number) => Promise<void>;
}

const HEARTBEAT_MS = 15_000;

/** Runs one job until a target or limit is reached. Safe to interrupt at any moment. */
export class Worker {
  private stopReason: string | null = null;
  private readonly abort = new AbortController();
  private readonly recent: boolean[] = [];
  private failures = 0;
  private job!: Job;
  private redo: number[] = [];
  private lastDiskCheck = 0;

  constructor(private readonly o: WorkerOptions) {}

  /** Finishes what is in flight, then stops. */
  stop(reason: string): void {
    // Waiting for tomorrow's budget is the one stop that a later, firmer one may replace.
    if (this.stopReason && (this.stopReason !== "daily_budget" || reason === "daily_budget")) return;
    this.stopReason = reason;
    this.o.log?.("stopping", { reason });
  }
  /** Drops what is in flight. Those attempts are redone when the job resumes. */
  abortNow(reason = "aborted"): void {
    this.stop(reason);
    this.abort.abort(new Error(reason));
  }

  async run(job: Job, { recheckOnly = false } = {}): Promise<{ reason: string; job: Job }> {
    const { store, config } = this.o;
    this.job = job;
    if (!store.acquire(job.id, config, job.target)) throw new Error(`Job ${job.id} is finished or is being run by another process.`);
    this.o.log?.("job_started", { job: job.id, target: job.target, resumedAt: job.next_index });
    const heartbeat = setInterval(() => {
      if (!store.renew(job.id)) this.abortNow("lease_lost");
    }, HEARTBEAT_MS);
    const deadline = this.o.maxRuntimeMs === undefined ? undefined : setTimeout(() => this.stop("max_runtime"), this.o.maxRuntimeMs);
    try {
      for (;;) {
        this.redo = store.unfinishedAttempts(job.id);
        await this.recheckHeld();
        if (recheckOnly) this.stop("recheck_done");
        const results = await Promise.allSettled(Array.from({ length: config.workers }, () => this.loop()));
        const crash = results.find((r) => r.status === "rejected");
        if (crash) throw crash.reason;
        if (!(this.o.continuous && this.stopReason === "daily_budget")) break;
        await this.waitForTomorrow();
        if (this.stopReason !== "daily_budget") break;
        this.stopReason = null;
      }
    } catch (error) {
      this.stopReason ??= "crashed";
      throw error;
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadline);
      store.release(job.id, this.stopReason === "target_reached" || recheckOnly ? "completed" : "paused", this.stopReason ?? "unknown");
      this.o.log?.("job_stopped", { job: job.id, reason: this.stopReason });
    }
    return { reason: this.stopReason!, job: store.job(job.id)! };
  }

  /** Gives candidates another chance that were held because a service was down. */
  private async recheckHeld(): Promise<void> {
    for (const held of this.o.store.heldCandidates()) {
      this.checkLimits();
      if (this.stopReason) break;
      let result: Verified;
      try {
        result = await this.o.pipeline.verify(held.text, held.origin, this.verifyOptions(held.origin, true));
      } catch (error) {
        if (!(error instanceof PublishingClosed)) throw error;
        this.stop(error.message);
        break;
      }
      // If it was held again, verify() stored a new copy.
      this.o.store.deleteCandidate(held.id);
      if (result.outcome !== "held") this.o.store.rollup(held.origin.model, held.origin.strategy, { held: -1, ...(result.outcome === "accepted" ? {} : { [result.outcome]: 1 }), cost_usd: result.costUsd });
      if (result.stop) this.stop(result.stop);
    }
  }

  private async loop(): Promise<void> {
    for (;;) {
      this.checkLimits();
      if (this.stopReason) return;
      try {
        await this.attempt();
      } catch (error) {
        // Anything unexpected ends the whole run, not just this worker.
        this.stop("crashed");
        throw error;
      }
      // Mock models never wait on I/O, so give timers and signals a turn.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  private async attempt(): Promise<void> {
    const { store, config, models, library, pipeline } = this.o;
    const { signal } = this.abort;
    const attempt = store.startAttempt(this.job.id, this.redo.shift());
    const seed = hash32(`${this.job.seed}:${attempt.index}`);
    const rng = new Rng(seed);
    const model = models[Number(rng.weighted(Object.fromEntries(models.map((m, i) => [String(i), m.weight]))))]!;
    const strategy = rng.weighted<Strategy>(config.strategies);
    const rewriteSource = strategy === "rewriting" ? store.takeRewritable() : undefined;
    const batchSize = effectiveBatchSize(strategy, config.batchSize);
    const spec = buildPrompt({ strategy, seed, batchSize, library, rewriteSource });
    store.describeAttempt(attempt.id, model.generator.id, spec, { temperature: model.temperature, maxTokens: model.maxTokens });

    let result;
    try {
      result = await withRetry(() => model.generator.generate({ spec, temperature: model.temperature, maxTokens: model.maxTokens, signal }), {
        retries: config.retries, signal, sleep: this.o.retrySleep,
        onRetry: (error, delayMs) => this.o.log?.("provider_retry", { model: model.generator.id, error: error.message, delayMs: Math.round(delayMs) }),
      });
      this.failures = 0;
    } catch (error) {
      if (signal.aborted || error instanceof BudgetExceeded) {
        store.returnAttempt(attempt.id);
        if (error instanceof BudgetExceeded) this.stop(`${error.limit}_budget`);
        return;
      }
      store.failAttempt(attempt.id, model.generator.id, strategy, (error as Error).message);
      this.o.log?.("attempt_failed", { attempt: attempt.index, model: model.generator.id, error: (error as Error).message });
      if (++this.failures >= config.stopWhen.consecutiveFailures) this.stop("provider_failures");
      return;
    }

    const createdAt = new Date().toISOString();
    const originOf = (i: number): Origin => {
      // With a joke missing or extra, there is no telling which brief each one answers.
      const brief = result.candidates.length === spec.briefs.length ? spec.briefs[i] : undefined;
      return {
        attemptId: attempt.id, model: model.generator.id, strategy, createdAt,
        category: brief?.concepts[0]?.category ?? "general",
        meta: { template: spec.template, seed, concepts: brief?.concepts.map((c) => c.text), setting: brief?.setting, technique: brief?.technique, format: brief?.format, batch: batchSize, temperature: model.temperature },
      };
    };
    const outcomes: Partial<Record<Outcome, number>> = {};
    let verifyCost = 0;
    let verdicts;
    try {
      verdicts = await pipeline.moderateTogether(result.candidates, signal);
    } catch {
      return store.returnAttempt(attempt.id); // Aborted.
    }
    for (const [i, text] of result.candidates.entries()) {
      const origin = originOf(i);
      let verified: Verified;
      try {
        verified = await pipeline.verify(text, origin, { ...this.verifyOptions(origin, false), verdicts, cutShort: result.truncated && i === result.candidates.length - 1 });
      } catch (error) {
        if (error instanceof PublishingClosed) {
          this.stop(error.message);
          break;
        }
        if (signal.aborted) return store.returnAttempt(attempt.id);
        throw error;
      }
      const { outcome } = verified;
      verifyCost += verified.costUsd;
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      if (outcome !== "accepted") store.rollup(origin.model, strategy, { candidates: 1, [outcome]: 1 });
      this.o.log?.("candidate", { attempt: attempt.index, outcome, reason: verified.reason });
      if (verified.stop) this.stop(verified.stop);
      if (outcome !== "held") this.trackRejections(outcome !== "accepted");
    }
    // An empty answer still counts as a failed candidate, so a silent model cannot loop for ever.
    if (result.candidates.length === 0) {
      store.rollup(model.generator.id, strategy, { candidates: 1, structure: 1 });
      outcomes.structure = 1;
      this.trackRejections(true);
    }
    store.finishAttempt(attempt.id, model.generator.id, strategy, result, outcomes, verifyCost);
  }

  private verifyOptions(origin: Origin, recheck: boolean) {
    const { store, config } = this.o;
    return {
      signal: this.abort.signal,
      refuse: () => {
        const job = store.job(this.job.id)!;
        if (job.target !== null && job.accepted >= job.target) return "target_reached";
        if (store.published() >= config.approvedMilestone) return "milestone_reached";
        return null;
      },
      onPublish: () => {
        store.countAccepted(this.job.id);
        // A rechecked candidate was already counted as a candidate when it was first held.
        store.rollup(origin.model, origin.strategy, { accepted: 1, candidates: recheck ? 0 : 1 });
        this.o.onProgress?.(store.job(this.job.id)!.accepted);
      },
    };
  }

  private trackRejections(rejected: boolean): void {
    const { rejectionWindow, rejectionRateAbove } = this.o.config.stopWhen;
    this.recent.push(rejected);
    if (this.recent.length > rejectionWindow) this.recent.shift();
    if (this.recent.length === rejectionWindow && this.recent.filter(Boolean).length / rejectionWindow > rejectionRateAbove) this.stop("rejection_rate");
  }

  private checkLimits(): void {
    const { store, config, stopFile } = this.o;
    if (stopFile && existsSync(stopFile)) return this.stop("emergency_stop");
    const job = store.job(this.job.id)!;
    if (job.target !== null && job.accepted >= job.target) return this.stop("target_reached");
    if (store.published() >= config.approvedMilestone) return this.stop("milestone_reached");
    if (Date.now() - this.lastDiskCheck > 10_000 && config.database !== ":memory:") {
      this.lastDiskCheck = Date.now();
      const disk = statfsSync(dirname(config.database));
      if ((disk.bavail * disk.bsize) / 1e9 < config.stopWhen.freeDiskBelowGb) return this.stop("disk_nearly_full");
      if (existsSync(config.database) && statSync(config.database).size / 1e9 > config.stopWhen.databaseAboveGb) return this.stop("database_too_large");
    }
  }

  private async waitForTomorrow(): Promise<void> {
    const tomorrow = new Date().setUTCHours(24, 0, 5, 0);
    this.o.log?.("waiting_for_daily_budget", { until: new Date(tomorrow).toISOString() });
    while (Date.now() < tomorrow) {
      await sleep(Math.min(5_000, tomorrow - Date.now()), this.abort.signal).catch(() => {});
      if (this.o.stopFile && existsSync(this.o.stopFile)) this.stop("emergency_stop");
      if (this.stopReason !== "daily_budget") return;
    }
  }
}
