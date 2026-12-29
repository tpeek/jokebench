import { OpenAICompatibleClient } from "@omj/generation";

const BASE = "https://openrouter.ai/api/v1";

interface ListedModel {
  id: string;
  pricing: { prompt: string; completion: string };
  supported_parameters?: string[];
  reasoning?: { mandatory?: boolean; supported_efforts?: string[] | null };
  top_provider?: { max_completion_tokens?: number | null };
}

/** Room for a model that always thinks first. Without it, the thinking uses up the answer's tokens and the jokes are cut off. */
const THINKING_ROOM = 12_000;
/** The listed price is the cheapest host's, which may be unavailable. Budgets set aside this much more; what is recorded is the real charge. */
const HEADROOM = 1.5;
const EFFORTS = ["minimal", "low", "medium", "high"];

/** A model on OpenRouter, which may charge up to 1.5 times its listed price. `thinkingRoom` is how many extra tokens an answer needs. */
export async function openRouter(model: string, apiKey: string | undefined): Promise<OpenAICompatibleClient & { thinkingRoom: number }> {
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is missing. Save it with: npm run save-key -- OPENROUTER_API_KEY");
  const response = await fetch(`${BASE}/models`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`OpenRouter's price list: HTTP ${response.status}`);
  const { data } = (await response.json()) as { data: ListedModel[] };
  const found = data.find((m) => m.id === model);
  if (!found) throw new Error(`OpenRouter has no model called ${model}.`);
  const price = { input: Number(found.pricing.prompt) * 1e6 * HEADROOM, output: Number(found.pricing.completion) * 1e6 * HEADROOM };
  if (!(price.input >= 0 && price.output >= 0)) throw new Error(`${model} has no fixed price.`);
  const always = found.reasoning?.mandatory === true, listed = found.reasoning?.supported_efforts;
  const effort = listed ? EFFORTS.find((e) => listed.includes(e)) : "low";
  const thinkingRoom = always ? Math.min(THINKING_ROOM, Math.max(0, (found.top_provider?.max_completion_tokens ?? 32_000) - 4000)) : 0;
  return Object.assign(new OpenAICompatibleClient({
    provider: "openrouter", model, baseUrl: BASE, apiKey, price, timeoutMs: 120_000,
    extraBody: {
      provider: { max_price: { prompt: price.input, completion: price.output } },
      // Thinking first multiplies the cost and adds little to a one-line joke.
      ...(always || found.supported_parameters?.includes("reasoning") ? { reasoning: always ? { effort } : { enabled: false } } : {}),
    },
  }), { thinkingRoom });
}
