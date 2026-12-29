import { readFileSync } from "node:fs";
import { z } from "zod";
import { STRATEGIES, type Strategy } from "@omj/shared";

const ollama = z.strictObject({
  provider: z.literal("ollama"),
  model: z.string().min(1),
  baseUrl: z.url().optional(),
  think: z.boolean().optional(),
  timeoutMs: z.number().positive().optional(),
});
const openai = z.strictObject({
  provider: z.literal("openai-compatible"),
  /** Name used for spending limits. */
  name: z.string().min(1),
  model: z.string().min(1),
  baseUrl: z.url(),
  /** Name of the environment variable that holds the key. Never the key itself. */
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/, "must be the name of an environment variable").optional(),
  /** US dollars per million tokens. */
  price: z.strictObject({ input: z.number().nonnegative(), output: z.number().nonnegative() }),
  supportsJsonSchema: z.boolean().optional(),
  maxTokensField: z.enum(["max_tokens", "max_completion_tokens"]).optional(),
  timeoutMs: z.number().positive().optional(),
});
const claudeCli = z.strictObject({
  provider: z.literal("claude-cli"),
  model: z.string().min(1),
  /** Highest API-equivalent cost of one call. */
  maxUsdPerCall: z.number().positive(),
  timeoutMs: z.number().positive().optional(),
});
const mock = z.strictObject({ provider: z.literal("mock") });
export const chatModel = z.discriminatedUnion("provider", [ollama, openai, claudeCli]);
export type ChatModelConfig = z.infer<typeof chatModel>;

const tuning = { weight: z.number().positive().default(1), temperature: z.number().min(0).max(2).default(1), maxTokens: z.number().int().positive().default(250) };
const generatorModel = z.discriminatedUnion("provider", [ollama.extend(tuning), openai.extend(tuning), claudeCli.extend(tuning), mock.extend(tuning)]);
export type GeneratorModelConfig = z.infer<typeof generatorModel>;

const fraction = z.number().min(0).max(1);
export const configSchema = z
  .strictObject({
    /** "mock" and "real" jokes are never allowed into the same database. */
    kind: z.enum(["mock", "real"]),
    database: z.string().min(1),
    allowPaidProviders: z.boolean().default(false),
    models: z.array(generatorModel).min(1),
    moderation: z.strictObject({
      primary: z.union([chatModel, mock]),
      /** Must also agree whenever the local screen or the primary model is unsure. */
      secondary: chatModel.optional(),
    }),
    embeddings: z.discriminatedUnion("provider", [
      z.strictObject({ provider: z.literal("lexical") }),
      z.strictObject({ provider: z.literal("ollama"), model: z.string(), baseUrl: z.url().optional(), dimensions: z.number().int().positive().optional(), prefix: z.string().optional() }),
    ]),
    duplicateJudge: chatModel.optional(),
    /** Rates how funny jokes are, for "npm run evaluate". It never blocks publication. */
    humor: chatModel.optional(),
    /** Compares the top scorers head to head. Uses "humor" if left out. */
    ranker: chatModel.optional(),
    /** Relative weights. Strategies left out are not used. */
    strategies: z.partialRecord(z.enum(STRATEGIES), z.number().nonnegative()).default(() => Object.fromEntries(STRATEGIES.filter((s) => s !== "generic").map((s) => [s, 1])) as Partial<Record<Strategy, number>>),
    batchSize: z.number().int().min(1).max(20).default(1),
    workers: z.number().int().min(1).max(64).default(2),
    retries: z.number().int().min(0).max(10).default(4),
    thresholds: z
      .strictObject({
        near: fraction.default(0.6),
        nearWithSamePunchline: fraction.default(0.25),
        semantic: fraction.default(0.92),
        semanticAmbiguous: fraction.default(0.85),
        semanticPunchline: fraction.default(0.92),
      })
      .prefault({}),
    /** The worker will not publish beyond this many jokes until someone raises it. */
    approvedMilestone: z.number().int().positive().default(1000),
    spending: z
      .strictObject({ totalUsd: z.number().nonnegative().default(0), dailyUsd: z.number().nonnegative().default(0), perProviderDailyUsd: z.record(z.string(), z.number().nonnegative()).optional() })
      .prefault({}),
    stopWhen: z
      .strictObject({
        rejectionRateAbove: fraction.default(0.9),
        rejectionWindow: z.number().int().min(10).default(200),
        consecutiveFailures: z.number().int().min(1).default(5),
        freeDiskBelowGb: z.number().nonnegative().default(2),
        databaseAboveGb: z.number().positive().default(20),
      })
      .prefault({}),
  })
  .superRefine((config, ctx) => {
    const problem = (message: string) => ctx.addIssue({ code: "custom", message });
    if (config.kind === "real") {
      if (config.models.some((m) => m.provider === "mock")) problem('The mock generator needs "kind": "mock".');
      if (config.moderation.primary.provider === "mock") problem("Real jokes need a real moderation model.");
      if (config.embeddings.provider === "lexical" && config.approvedMilestone > 100) problem("Beyond 100 real jokes an embedding model is needed: the lexical one cannot recognise paraphrases.");
    } else if (config.models.some((m) => m.provider !== "mock")) problem('Real models need "kind": "real".');
    const chats = [...config.models, config.moderation.primary, config.moderation.secondary, config.duplicateJudge, config.humor, config.ranker];
    for (const chat of chats) {
      if (chat?.provider === "claude-cli" && !config.allowPaidProviders) problem('Claude uses up your subscription or API credit. Set "allowPaidProviders": true to use it.');
      if (chat?.provider !== "openai-compatible") continue;
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(chat.baseUrl).hostname);
      if (local && chat.price.input + chat.price.output === 0) continue;
      if (!config.allowPaidProviders) problem(`${chat.name} is a remote or paid provider. Set "allowPaidProviders": true to use it.`);
      if (chat.price.input + chat.price.output === 0) problem(`${chat.name} needs its real price, so that spending limits work.`);
    }
    if (config.thresholds.semanticAmbiguous > config.thresholds.semantic) problem("semanticAmbiguous cannot be above semantic.");
    if (!Object.values(config.strategies).some((w) => w! > 0)) problem("At least one strategy needs a positive weight.");
  });

export type GeneratorConfig = z.infer<typeof configSchema>;

export function parseConfig(input: unknown): GeneratorConfig {
  const result = configSchema.safeParse(input);
  if (!result.success) throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  return result.data;
}
export const loadConfig = (path: string) => parseConfig(JSON.parse(readFileSync(path, "utf8")));
