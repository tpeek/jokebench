import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "@omj/database/node";
import type { SpendLedger } from "@omj/generation";
import type { GenerationResult, Outcome, PromptSpec } from "@omj/shared";

export interface Origin {
  attemptId: number;
  model: string;
  strategy: string;
  category: string;
  meta: Record<string, unknown>;
  createdAt: string;
}
export interface Job {
  id: number;
  seed: number;
  target: number | null;
  accepted: number;
  cost_usd: number;
  next_index: number;
  status: string;
  stop_reason: string | null;
}
export interface Attempt {
  id: number;
  index: number;
}
export interface HeldCandidate {
  id: number;
  text: string;
  origin: Origin;
}

const now = () => new Date().toISOString();
const LEASE_MS = 60_000;
const MAX_TRIES = 3;
const REWRITE_POOL = 500;

/** Everything the worker persists, apart from duplicate indexes. */
export class WorkerStore implements SpendLedger {
  readonly owner = randomUUID();
  private currentJob: number | null = null;
  constructor(readonly db: DatabaseSync) {}

  claimKind(kind: string): void {
    this.db.prepare("INSERT OR IGNORE INTO meta VALUES ('kind', ?)").run(kind);
    const current = this.db.prepare("SELECT value FROM meta WHERE key = 'kind'").get()!.value;
    if (current !== kind) throw new Error(`This database holds ${current} jokes, so ${kind} ones cannot be added to it. Use another "database" path.`);
  }

  published(): number {
    return this.db.prepare("SELECT value FROM counters WHERE name = 'published'").get()!.value as number;
  }

  // ---- Jobs ----

  createJob(config: unknown, seed: number, target: number | null): Job {
    const row = this.db
      .prepare("INSERT INTO jobs (config, seed, target, status, created_at, updated_at) VALUES (?, ?, ?, 'paused', ?, ?) RETURNING id")
      .get(JSON.stringify(config), seed, target, now(), now())!;
    return this.job(row.id as number)!;
  }
  job(id: number): Job | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Job | undefined;
  }
  latestUnfinishedJob(): Job | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE status <> 'completed' ORDER BY id DESC LIMIT 1").get() as Job | undefined;
  }
  jobs(): Job[] {
    return this.db.prepare("SELECT * FROM jobs ORDER BY id DESC LIMIT 20").all() as unknown as Job[];
  }
  /** Takes a job unless another live worker process holds it. */
  acquire(jobId: number, config: unknown, target: number | null): boolean {
    const acquired =
      this.db
        .prepare(
          `UPDATE jobs SET lease_owner = ?, lease_expires_at = ?, status = 'running', stop_reason = NULL, config = ?, target = ?,
           resume_count = resume_count + (next_index > 0), updated_at = ?
           WHERE id = ? AND status <> 'completed' AND (lease_owner IS NULL OR lease_expires_at < ?)`,
        )
        .run(this.owner, Date.now() + LEASE_MS, JSON.stringify(config), target, now(), jobId, Date.now()).changes === 1;
    if (acquired) this.currentJob = jobId;
    return acquired;
  }
  renew(jobId: number): boolean {
    return this.db.prepare("UPDATE jobs SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_owner = ?").run(Date.now() + LEASE_MS, now(), jobId, this.owner).changes === 1;
  }
  release(jobId: number, status: "paused" | "completed", reason: string): void {
    this.db
      .prepare("UPDATE jobs SET status = ?, stop_reason = ?, lease_owner = NULL, lease_expires_at = 0, updated_at = ? WHERE id = ? AND lease_owner = ?")
      .run(status, reason, now(), jobId, this.owner);
  }

  // ---- Attempts ----

  /** Attempts that were cut off by a crash or an abort. Ones that keep failing are given up on. */
  unfinishedAttempts(jobId: number): number[] {
    this.db.prepare("UPDATE attempts SET status = 'failed', error = 'interrupted too often', finished_at = ? WHERE job_id = ? AND status = 'started' AND tries >= ?").run(now(), jobId, MAX_TRIES);
    return this.db.prepare("SELECT attempt_index AS i FROM attempts WHERE job_id = ? AND status = 'started' ORDER BY attempt_index").all(jobId).map((r) => r.i as number);
  }
  startAttempt(jobId: number, redo?: number): Attempt {
    return transaction(this.db, () => {
      const index = redo ?? (this.db.prepare("UPDATE jobs SET next_index = next_index + 1 WHERE id = ? RETURNING next_index - 1 AS i").get(jobId)!.i as number);
      const row = this.db
        .prepare(
          `INSERT INTO attempts (job_id, attempt_index, status, created_at) VALUES (?, ?, 'started', ?)
           ON CONFLICT (job_id, attempt_index) DO UPDATE SET tries = tries + 1 RETURNING id`,
        )
        .get(jobId, index, now())!;
      return { id: row.id as number, index };
    });
  }
  describeAttempt(id: number, model: string, spec: PromptSpec, params: unknown): void {
    this.db.prepare("UPDATE attempts SET model = ?, strategy = ?, seed = ?, prompt = ?, params = ? WHERE id = ?").run(model, spec.strategy, spec.seed, JSON.stringify(spec), JSON.stringify(params), id);
  }
  /** Puts an attempt back as if it had not been tried, for stops that were not its fault. */
  returnAttempt(id: number): void {
    this.db.prepare("UPDATE attempts SET tries = tries - 1 WHERE id = ? AND status = 'started'").run(id);
  }
  finishAttempt(id: number, model: string, strategy: string, result: GenerationResult, outcomes: Partial<Record<Outcome, number>>, verifyCost: number): void {
    const cost = result.costUsd + verifyCost;
    transaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE attempts SET status = 'done', input_tokens = ?, output_tokens = ?, duration_ms = ?, cost_usd = ?, accepted = ?, outcomes = ?, finished_at = ? WHERE id = ?`,
        )
        .run(result.inputTokens ?? null, result.outputTokens ?? null, Math.round(result.durationMs), cost, outcomes.accepted ?? 0, JSON.stringify(outcomes), now(), id);
      this.rollup(model, strategy, { attempts: 1, input_tokens: result.inputTokens ?? 0, output_tokens: result.outputTokens ?? 0, duration_ms: Math.round(result.durationMs), cost_usd: cost });
    });
  }
  failAttempt(id: number, model: string, strategy: string, error: string): void {
    transaction(this.db, () => {
      this.db.prepare("UPDATE attempts SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(error.slice(0, 500), now(), id);
      this.rollup(model, strategy, { attempts: 1 });
    });
  }

  /** Adds to this hour's public totals. Keys are column names from code, never from input. */
  rollup(model: string, strategy: string, add: Record<string, number>): void {
    const columns = Object.keys(add);
    this.db
      .prepare(
        `INSERT INTO generation_hourly (hour, model, strategy, ${columns.join(", ")}) VALUES (?, ?, ?, ${columns.map(() => "?").join(", ")})
         ON CONFLICT (hour, model, strategy) DO UPDATE SET ${columns.map((c) => `${c} = ${c} + excluded.${c}`).join(", ")}`,
      )
      .run(now().slice(0, 13), model, strategy, ...Object.values(add));
  }

  // ---- Jokes and candidates ----

  insertJoke(text: string, hash: string, origin: Origin, moderation: string): number {
    const row = this.db
      .prepare(
        `INSERT INTO jokes (text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(text, hash, origin.category, origin.model, origin.strategy, JSON.stringify({ attempt: origin.attemptId, ...origin.meta }), moderation, origin.createdAt, now())!;
    return row.id as number;
  }
  countAccepted(jobId: number): void {
    this.db.prepare("UPDATE jobs SET accepted = accepted + 1 WHERE id = ?").run(jobId);
  }
  keepCandidate(status: "held" | "quarantined" | "rewritable", text: string, reason: string, origin: Origin): void {
    if (status === "rewritable" && (this.db.prepare("SELECT COUNT(*) AS n FROM candidates WHERE status = 'rewritable'").get()!.n as number) >= REWRITE_POOL) return;
    this.db.prepare("INSERT INTO candidates (text, status, reason, context, created_at) VALUES (?, ?, ?, ?, ?)").run(text, status, reason.slice(0, 500), JSON.stringify(origin), now());
  }
  takeRewritable(): string | undefined {
    return this.db.prepare("DELETE FROM candidates WHERE id = (SELECT id FROM candidates WHERE status = 'rewritable' ORDER BY id LIMIT 1) RETURNING text").get()?.text as string | undefined;
  }
  heldCandidates(): HeldCandidate[] {
    return this.db.prepare("SELECT id, text, context FROM candidates WHERE status = 'held' ORDER BY id").all().map((r) => ({ id: r.id as number, text: r.text as string, origin: JSON.parse(r.context as string) as Origin }));
  }
  deleteCandidate(id: number): void {
    this.db.prepare("DELETE FROM candidates WHERE id = ?").run(id);
  }

  // ---- Spending ----

  /** Records every billed call, including ones whose answer was never used. */
  add(provider: string, usd: number): void {
    this.db.prepare("UPDATE jobs SET cost_usd = cost_usd + ? WHERE id = ?").run(usd, this.currentJob);
    this.db.prepare("INSERT INTO spend VALUES (?, ?, ?) ON CONFLICT (day, provider) DO UPDATE SET usd = usd + excluded.usd").run(now().slice(0, 10), provider, usd);
  }
  total({ today, provider }: { today?: boolean; provider?: string }): number {
    return this.db
      .prepare("SELECT COALESCE(SUM(usd), 0) AS usd FROM spend WHERE (? IS NULL OR day = ?) AND (? IS NULL OR provider = ?)")
      .get(today ? 1 : null, now().slice(0, 10), provider ?? null, provider ?? null)!.usd as number;
  }
}
