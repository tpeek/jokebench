import { z } from "zod";
import { badResponse, postJson, type ChatClient, type ChatRequest, type ChatResponse } from "./chat.ts";

// Fields per https://docs.ollama.com/api/chat
const responseSchema = z.object({
  message: z.object({ content: z.string() }),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
  logprobs: z.array(z.object({ top_logprobs: z.array(z.object({ token: z.string(), logprob: z.number() })).optional() })).optional(),
});

export interface OllamaOptions {
  model: string;
  baseUrl?: string;
  /** Sent only when set. `false` switches off reasoning on models that support the control. */
  think?: boolean;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class OllamaClient implements ChatClient {
  readonly provider = "ollama";
  readonly id: string;
  constructor(private readonly options: OllamaOptions) {
    this.id = `ollama/${options.model}`;
  }
  maxCost(): number {
    return 0;
  }
  async chat(request: ChatRequest): Promise<ChatResponse> {
    const started = performance.now();
    const data = await this.post(request, request.jsonSchema ? { format: request.jsonSchema.schema } : {});
    return {
      text: data.message.content,
      truncated: data.done_reason === "length",
      inputTokens: data.prompt_eval_count,
      outputTokens: data.eval_count,
      durationMs: performance.now() - started,
      costUsd: 0,
    };
  }
  async lean(request: ChatRequest, options: readonly [string, string]): Promise<number> {
    const data = await this.post({ ...request, maxTokens: 1 }, { logprobs: true, top_logprobs: 20 });
    const top = data.logprobs?.[0]?.top_logprobs ?? [];
    const of = (option: string) => top.find((t) => t.token.trim() === option)?.logprob;
    const [first, second] = [of(options[0]), of(options[1])];
    if (first === undefined && second === undefined) throw badResponse(this.id, `neither ${options.join(" nor ")} among the likely answers`);
    // An option that is not listed is less likely than everything that is.
    const floor = Math.min(...top.map((t) => t.logprob));
    return (first ?? floor) - (second ?? floor);
  }

  private async post(request: ChatRequest, extra: Record<string, unknown>) {
    const { model, baseUrl = "http://localhost:11434", think, timeoutMs = 120_000 } = this.options;
    const raw = await postJson(this.id, {
      url: `${baseUrl}/api/chat`,
      timeoutMs,
      signal: request.signal,
      fetch: this.options.fetch,
      body: {
        model,
        messages: request.messages,
        stream: false,
        ...(think === undefined ? {} : { think }),
        ...extra,
        options: { temperature: request.temperature, num_predict: request.maxTokens, seed: request.seed },
      },
    });
    const parsed = responseSchema.safeParse(raw);
    if (!parsed.success) throw badResponse(this.id, z.prettifyError(parsed.error));
    return parsed.data;
  }
}
