import type { ChatClient } from "@omj/generation";
export { Budget, BudgetedClient, LlmJokeGenerator, MockJokeGenerator, ProviderError } from "@omj/generation";

/** A chat model that charges a fixed price per answer. */
export function unitTestClient(price: number): ChatClient {
  let n = 0;
  return {
    id: "priced/model", provider: "priced", maxCost: () => price,
    chat: async () => ({ text: `Reason number ${++n} to befriend a badger: free digging.`, truncated: false, durationMs: 1, costUsd: price }),
  };
}
