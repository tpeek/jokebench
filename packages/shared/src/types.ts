import { z } from "zod";
import type { Category, Format, Strategy, Technique } from "./constants.ts";

export interface Concept {
  text: string;
  category: Category;
}

/** What one joke in a prompt should be about. */
export interface JokeBrief {
  concepts: Concept[];
  setting?: string;
  technique?: Technique;
  format?: Format;
}

/** Everything needed to reproduce a prompt. `turns` are sent in order as one conversation. */
export interface PromptSpec {
  seed: number;
  strategy: Strategy;
  template: string;
  /** One per joke asked for, in order. */
  briefs: JokeBrief[];
  batchSize: number;
  turns: string[];
}

export interface GenerationRequest {
  spec: PromptSpec;
  temperature: number;
  maxTokens: number;
  signal?: AbortSignal;
}

export interface GenerationResult {
  candidates: string[];
  /** The provider stopped at the token limit, so the last candidate may be cut short. */
  truncated: boolean;
  inputTokens?: number;
  outputTokens?: number;
  durationMs: number;
  costUsd: number;
}

export interface JokeGenerator {
  id: string;
  generate(request: GenerationRequest): Promise<GenerationResult>;
}

/** What happened to one candidate. */
export const OUTCOMES = [
  "accepted", "structure", "exact", "moderation", "near", "semantic", "quarantined", "held",
] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const voteBody = z.object({ value: z.union([z.literal(-1), z.literal(0), z.literal(1)]) });
export const REPORT_REASONS = ["offensive", "not_family_friendly"] as const;
export const reportBody = z.object({ reason: z.enum(REPORT_REASONS) });
export type VoteValue = z.infer<typeof voteBody>["value"];
export type ReportReason = z.infer<typeof reportBody>["reason"];

// ---- Files the static website reads ----

/** Jokes 1 to 100 are in jokes/0.json, 101 to 200 in jokes/1.json, and so on. */
export const CHUNK_SIZE = 100;
export type JokeChunk = [id: number, text: string][];
export interface Manifest {
  published: number;
  goal: number;
  demo: boolean;
  /** Highest id in use. Removed jokes leave gaps below it. */
  lastId: number;
}
/** best.json: the highest rated jokes, best first. Empty until jokes have been rated. */
export type BestJokes = JokeChunk;

// ---- API responses shared by the API and the website ----

export interface PublicJoke {
  id: number;
  text: string;
  category: string;
  likes: number;
  dislikes: number;
  myVote: VoteValue;
}
export interface RandomResponse {
  joke: PublicJoke | null;
  published: number;
  goal: number;
  /** True when the jokes came from the mock generator rather than a language model. */
  demo: boolean;
}
export interface TopResponse {
  jokes: Omit<PublicJoke, "myVote">[];
}
export interface PerformanceRow {
  name: string;
  attempts: number;
  candidates: number;
  accepted: number;
  costUsd: number;
  likes: number;
  dislikes: number;
}
export interface StatsResponse {
  demo: boolean;
  published: number;
  goal: number;
  attempts: number;
  candidates: number;
  rejections: { structure: number; exact: number; moderation: number; near: number; semantic: number; quarantined: number; held: number };
  likes: number;
  dislikes: number;
  costUsd: number;
  /** Accepted jokes per hour over the hours in which the generator ran. */
  perHour: number | null;
  models: PerformanceRow[];
  strategies: PerformanceRow[];
  categories: { name: string; count: number }[];
  /** Cumulative accepted jokes, one point per hour or day. */
  progress: { t: string; total: number }[];
  humorScores: { bucket: number; count: number }[];
  /** Only for the full collection, which was written in bulk and so has none of the generator's own figures above. */
  collection?: CollectionStats;
  generatedAt: string;
}
export interface CollectionStats {
  /** How many different AI models wrote the published jokes. */
  models: number;
  /** Jokes kept off the site because a check found them unsuitable. */
  hidden: number;
  /** Most jokes first. Models with under 1% of the jokes are left out: `models` minus these is how many. */
  writers: { name: string; jokes: number; rated: number; average: number | null }[];
  /** Ratings out of 5, guessed by an AI. `from` is the lower edge of a half-point step. */
  ratings: { rated: number; average: number; steps: { from: number; count: number }[] } | null;
}

/** The JokeBench page: how AI models compare at writing jokes. Written by scripts/jokebench-page.ts. */
export interface JokeBench {
  /** Goes up when the way of scoring changes, so that scores from different versions are not compared. */
  version: number;
  date: string;
  /** Every model wrote one joke about each. */
  subjects: number;
  companies: number;
  /** How many models everyone plays against. They and their jokes stay the same within a version. */
  opponents: number;
  /** The final round, best first. `wins` is out of 100 pairs; `repeats` is how many of its jokes were not original. */
  ranked: { maker: string; name: string; wins: number; repeats: number; jokes: { subject: string; text: string }[] }[];
  /** Models left out before the final round, best first. `points` is how many of its jokes were original and funnier than the middle one. */
  others: { maker: string; name: string; points: number; repeats: number }[];
  /** Models asked again for some jokes because our own length limit had cut their answers off. */
  askedAgain?: string[];
}
