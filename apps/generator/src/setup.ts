import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "@omj/database/node";
import { DuplicateIndex, LexicalEmbedder, LlmDuplicateJudge, OllamaEmbedder, type Embedder } from "@omj/deduplication";
import { Budget, BudgetedClient, ClaudeCliClient, LlmJokeGenerator, MockJokeGenerator, OllamaClient, OpenAICompatibleClient, type ChatClient } from "@omj/generation";
import { LlmHumorJudge } from "@omj/evaluation";
import { LlmModerator, MockModerator } from "@omj/moderation";
import { ConceptLibrary } from "@omj/prompts";
import type { ChatModelConfig, GeneratorConfig } from "./config.ts";
import { Pipeline } from "./pipeline.ts";
import { WorkerStore } from "./store.ts";
import type { Model } from "./worker.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const fromRoot = (path: string) => (isAbsolute(path) || path === ":memory:" ? path : resolve(ROOT, path));

export function openStore(config: GeneratorConfig): WorkerStore {
  const store = new WorkerStore(openDatabase(config.database));
  store.claimKind(config.kind);
  return store;
}

export function createEmbedder(config: GeneratorConfig): Embedder {
  return config.embeddings.provider === "lexical" ? new LexicalEmbedder() : new OllamaEmbedder(config.embeddings);
}

export function createChatClient(config: ChatModelConfig, env: NodeJS.ProcessEnv = process.env): ChatClient {
  if (config.provider === "ollama") return new OllamaClient(config);
  if (config.provider === "claude-cli") return new ClaudeCliClient({ ...config, command: env.CLAUDE_CLI });
  const { name, apiKeyEnv, ...rest } = config;
  const apiKey = apiKeyEnv ? env[apiKeyEnv] : undefined;
  if (apiKeyEnv && !apiKey) throw new Error(`Set the ${apiKeyEnv} environment variable to use ${name}.`);
  return new OpenAICompatibleClient({ ...rest, provider: name, apiKey });
}

/** Builds the working parts from configuration. Every model call goes through the one budget. */
export function assemble(config: GeneratorConfig, store: WorkerStore, job: { maxUsd?: number; spentUsd?: number } = {}) {
  const budget = new Budget(store, { ...config.spending, jobUsd: job.maxUsd }, job.spentUsd);
  const client = (c: ChatModelConfig) => new BudgetedClient(createChatClient(c), budget);
  const library = ConceptLibrary.load();

  const models: Model[] = config.models.map((m) => {
    const { weight, temperature, maxTokens, ...chat } = m;
    return { weight, temperature, maxTokens, generator: chat.provider === "mock" ? new MockJokeGenerator(library) : new LlmJokeGenerator(client(chat)) };
  });
  const { primary, secondary } = config.moderation;
  const embedder = createEmbedder(config);
  const index = new DuplicateIndex(store.db, config.thresholds);
  index.claimEmbedder(embedder.id);
  const pipeline = new Pipeline({
    store, index, embedder,
    moderator: primary.provider === "mock" ? new MockModerator() : new LlmModerator(client(primary), { retries: config.retries }),
    secondaryModerator: secondary && new LlmModerator(client(secondary), { retries: config.retries }),
    judge: config.duplicateJudge && new LlmDuplicateJudge(client(config.duplicateJudge), config.retries),
    retries: config.retries,
  });
  const humor = config.humor && new LlmHumorJudge(client(config.humor), config.retries);
  const ranker = (config.ranker ? new LlmHumorJudge(client(config.ranker), config.retries) : humor)?.pairJudge();
  return { library, models, pipeline, index, humor, ranker };
}
