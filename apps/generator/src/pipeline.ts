import { transaction } from "@omj/database/node";
import {
  DuplicateIndex, cleanDisplayText, structuralProblem, textHash, textsToEmbed, toVectors,
  type DuplicateJudge, type Embedder, type JokeVectors,
} from "@omj/deduplication";
import { BudgetExceeded, withRetry } from "@omj/generation";
import { ModerationUnavailable, screenLocally, type ModerationVerdict, type Moderator } from "@omj/moderation";
import type { Outcome } from "@omj/shared";
import type { Origin, WorkerStore } from "./store.ts";

export interface PipelineParts {
  store: WorkerStore;
  index: DuplicateIndex;
  moderator: Moderator;
  secondaryModerator?: Moderator;
  embedder: Embedder;
  judge?: DuplicateJudge;
  retries: number;
}
export interface Verified {
  outcome: Outcome;
  reason: string;
  costUsd: number;
  /** Set when a service the pipeline depends on is down, so the worker should pause. */
  stop?: "moderation_unavailable" | "verification_unavailable" | "total_budget" | "daily_budget" | "job_budget";
}
/** Moderation results by clean text, or the error that stood in their way. */
export type Verdicts = ReadonlyMap<string, ModerationVerdict | Error>;

export interface VerifyOptions {
  /** From `moderateTogether`. A text that is missing is moderated on its own. */
  verdicts?: Verdicts;
  /** The model hit its token limit while writing this candidate. */
  cutShort?: boolean;
  signal?: AbortSignal;
  /** Runs in the publishing transaction. Return a reason to leave the joke unpublished. */
  refuse?: () => string | null;
  /** Runs in the publishing transaction, after the joke is inserted. */
  onPublish?: () => void;
}

/** Thrown when a verified joke may not be published because a limit was reached first. */
export class PublishingClosed extends Error {}

/** Takes one candidate through every check, cheapest first, and publishes it if it passes them all. */
export class Pipeline {
  constructor(private readonly parts: PipelineParts) {}

  /** Moderates the candidates that get through the free checks in a single request. */
  async moderateTogether(candidates: string[], signal?: AbortSignal): Promise<Verdicts> {
    const texts = [...new Set(candidates.map(cleanDisplayText))].filter((text) => this.freeChecks(text) === null);
    if (texts.length === 0) return new Map();
    try {
      const verdicts = await this.parts.moderator.moderate(texts, signal);
      return new Map(texts.map((text, i) => [text, verdicts[i]!]));
    } catch (error) {
      if (signal?.aborted) throw error;
      return new Map(texts.map((text) => [text, error as Error]));
    }
  }

  /** Every check that costs nothing. Returns null if the text passes them all. */
  private freeChecks(text: string): { outcome: Outcome; reason: string } | null {
    const { index } = this.parts;
    const problem = structuralProblem(text);
    if (problem) return { outcome: "structure", reason: problem };
    if (index.exact(text) !== null) return { outcome: "exact", reason: "already published" };
    const screen = screenLocally(text);
    if (screen.decision === "unsafe") return { outcome: "moderation", reason: screen.reason };
    const near = index.near(text);
    return near && { outcome: "near", reason: `${near.similarity.toFixed(2)} similar to #${near.jokeId}` };
  }

  async verify(raw: string, origin: Origin, options: VerifyOptions = {}): Promise<Verified> {
    const { store, index } = this.parts;
    const text = cleanDisplayText(raw);
    let costUsd = 0;
    const done = (outcome: Outcome, reason: string, stop?: Verified["stop"]): Verified => ({ outcome, reason, costUsd, stop });

    if (options.cutShort) return done("structure", "incomplete");
    const failed = this.freeChecks(text);
    if (failed) {
      if (failed.outcome === "near") store.keepCandidate("rewritable", text, "near duplicate", origin);
      return done(failed.outcome, failed.reason);
    }

    try {
      const known = options.verdicts?.get(text);
      if (known instanceof Error) throw known;
      let verdict = known ?? (await this.parts.moderator.moderate([text], options.signal))[0]!;
      costUsd += verdict.costUsd ?? 0;
      let moderatedBy = this.parts.moderator.id;
      const unsure = verdict.decision === "uncertain" || (verdict.decision === "safe" && screenLocally(text).decision === "uncertain");
      if (unsure && this.parts.secondaryModerator) {
        verdict = (await this.parts.secondaryModerator.moderate([text], options.signal))[0]!;
        costUsd += verdict.costUsd ?? 0;
        moderatedBy += `+${this.parts.secondaryModerator.id}`;
      }
      if (verdict.decision === "unsafe") return done("moderation", verdict.reason);
      if (verdict.decision !== "safe") {
        store.keepCandidate("quarantined", text, verdict.reason, origin);
        return done("quarantined", verdict.reason);
      }

      const vectors = toVectors(await withRetry(() => this.parts.embedder.embed(textsToEmbed(text), options.signal), { retries: this.parts.retries, signal: options.signal }));
      const cleared = new Set<number>();
      // Another worker may publish something similar while the judge is thinking, so the last look
      // happens inside the publishing transaction. If that finds a new lookalike, go round again.
      for (let round = 0; round < 5; round++) {
        const match = index.semantic(vectors, cleared);
        if (match.kind === "ambiguous" && this.parts.judge) {
          const { same, costUsd: cost } = await this.parts.judge.sameJoke(text, match.text, options.signal);
          costUsd += cost;
          if (same === null) {
            store.keepCandidate("quarantined", text, `unclear if same as #${match.jokeId}`, origin);
            return done("quarantined", "unclear duplicate");
          }
          if (same) return done("semantic", `judged the same as #${match.jokeId}`);
          cleared.add(match.jokeId);
          continue;
        }
        if (match.kind === "duplicate") return done("semantic", `${match.similarity.toFixed(2)} similar to #${match.jokeId}`);
        const published = this.publish(text, vectors, origin, moderatedBy, cleared, options);
        if (published) return done(published.outcome, published.reason);
      }
      store.keepCandidate("quarantined", text, "too many similar jokes", origin);
      return done("quarantined", "too many similar jokes");
    } catch (error) {
      if (error instanceof PublishingClosed || options.signal?.aborted) throw error;
      // Never publish on a failed check: keep the candidate and try it again later.
      const reason = (error as Error).message;
      store.keepCandidate("held", text, reason, origin);
      if (error instanceof BudgetExceeded) return done("held", reason, `${error.limit}_budget` as Verified["stop"]);
      return done("held", reason, error instanceof ModerationUnavailable ? "moderation_unavailable" : "verification_unavailable");
    }
  }

  /** Returns null if a new lookalike needs judging first. */
  private publish(text: string, vectors: JokeVectors, origin: Origin, moderatedBy: string, cleared: ReadonlySet<number>, options: VerifyOptions): { outcome: Outcome; reason: string } | null {
    const { store, index } = this.parts;
    return transaction(store.db, () => {
      if (index.exact(text) !== null) return { outcome: "exact", reason: "published meanwhile" };
      if (index.near(text)) return { outcome: "near", reason: "published meanwhile" };
      const match = index.semantic(vectors, cleared);
      if (match.kind === "duplicate") return { outcome: "semantic", reason: "published meanwhile" };
      if (match.kind === "ambiguous" && this.parts.judge) return null;
      const refusal = options.refuse?.();
      if (refusal) throw new PublishingClosed(refusal);
      const id = store.insertJoke(text, textHash(text), origin, `safe:${moderatedBy}`);
      index.add(id, text, vectors);
      options.onPublish?.();
      return { outcome: "accepted", reason: `#${id}` };
    });
  }
}
