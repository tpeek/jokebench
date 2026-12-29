import { OpenAICompatibleClient } from "@omj/generation";

const BASE = "https://openrouter.ai/api/v1";

interface ListedModel {
  id: string;
  pricing: { prompt: string; completion: string };
  supported_parameters?: string[];
  reasoning?: { mandatory?: boolean };
}

/** A model on OpenRouter at its current listed price, which is also the most it may charge. */
export async function openRouter(model: string, apiKey: string | undefined): Promise<OpenAICompatibleClient> {
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is missing. Save it with: npm run save-key -- OPENROUTER_API_KEY");
  const response = await fetch(`${BASE}/models`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`OpenRouter's price list: HTTP ${response.status}`);
  const { data } = (await response.json()) as { data: ListedModel[] };
  const found = data.find((m) => m.id === model);
  if (!found) throw new Error(`OpenRouter has no model called ${model}.`);
  const price = { input: Number(found.pricing.prompt) * 1e6, output: Number(found.pricing.completion) * 1e6 };
  if (!(price.input >= 0 && price.output >= 0)) throw new Error(`${model} has no fixed price.`);
  return new OpenAICompatibleClient({
    provider: "openrouter", model, baseUrl: BASE, apiKey, price, timeoutMs: 120_000,
    extraBody: {
      provider: { max_price: { prompt: price.input, completion: price.output } },
      // Thinking first multiplies the cost and adds little to a one-line joke.
      ...(found.supported_parameters?.includes("reasoning") ? { reasoning: found.reasoning?.mandatory ? { effort: "minimal" } : { enabled: false } } : {}),
    },
  });
}
