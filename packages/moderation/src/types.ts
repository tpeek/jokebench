export interface ModerationVerdict {
  decision: "safe" | "unsafe" | "uncertain";
  reason: string;
  costUsd?: number;
}
/** Throws ModerationUnavailable if it cannot reach verdicts. Callers must never treat that as safe. */
export interface Moderator {
  id: string;
  /** Returns one verdict per joke, in order. */
  moderate(jokes: string[], signal?: AbortSignal): Promise<ModerationVerdict[]>;
}
export class ModerationUnavailable extends Error {
  constructor(cause: unknown) {
    super(`Moderation unavailable: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "ModerationUnavailable";
  }
}
