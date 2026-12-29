import { z } from "zod";
import { badResponse, postJson, type ChatClient, type ChatRequest, type ChatResponse } from "./chat.ts";

const responseSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }), finish_reason: z.string().nullish() })).min(1),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number(), cost: z.number().optional() }).nullish(),
});

export interface OpenAICompatibleOptions {
  /** Name used for spending limits, for example "openrouter". */
  provider: string;
  model: string;
  /** Including the version segment, for example https://api.example.com/v1 */
  baseUrl: string;
  apiKey?: string;
  /** US dollars per million tokens. Required, so that spending can be tracked. Use 0 for a free local server. */
  price: { input: number; output: number };
  /** Set if the server supports `response_format: json_schema`. Otherwise only the prompt asks for JSON. */
  supportsJsonSchema?: boolean;
  /** Some servers reject `max_tokens` in favour of `max_completion_tokens`. */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  /** Anything else this server needs in the request, such as OpenRouter's `provider` and `reasoning`. */
  extraBody?: Record<string, unknown>;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class OpenAICompatibleClient implements ChatClient {
  readonly provider: string;
  readonly id: string;
  constructor(private readonly options: OpenAICompatibleOptions) {
    this.provider = options.provider;
    this.id = `${options.provider}/${options.model}`;
  }
  private cost(input: number, output: number): number {
    return (input * this.options.price.input + output * this.options.price.output) / 1_000_000;
  }
  maxCost(request: ChatRequest): number {
    // A token is never shorter than one UTF-8 byte, so the byte count is a safe upper bound.
    const bytes = Buffer.byteLength(JSON.stringify(request.messages)) + Buffer.byteLength(JSON.stringify(request.jsonSchema ?? ""));
    return this.cost(bytes, request.maxTokens);
  }
  async chat(request: ChatRequest): Promise<ChatResponse> {
    const o = this.options;
    const started = performance.now();
    const raw = await postJson(this.id, {
      url: `${o.baseUrl.replace(/\/$/, "")}/chat/completions`,
      timeoutMs: o.timeoutMs ?? 120_000,
      signal: request.signal,
      fetch: o.fetch,
      headers: o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {},
      body: {
        ...o.extraBody,
        model: o.model,
        messages: request.messages,
        temperature: request.temperature,
        [o.maxTokensField ?? "max_tokens"]: request.maxTokens,
        seed: request.seed,
        ...(request.jsonSchema && o.supportsJsonSchema
          ? { response_format: { type: "json_schema", json_schema: { name: request.jsonSchema.name, strict: true, schema: request.jsonSchema.schema } } }
          : {}),
      },
    });
    const parsed = responseSchema.safeParse(raw);
    if (!parsed.success) throw badResponse(this.id, z.prettifyError(parsed.error));
    const { choices, usage } = parsed.data;
    return {
      text: choices[0]!.message.content ?? "",
      truncated: choices[0]!.finish_reason === "length",
      inputTokens: usage?.prompt_tokens,
      outputTokens: usage?.completion_tokens,
      durationMs: performance.now() - started,
      // Without usage figures, assume the worst rather than record the call as free.
      // OpenRouter reports what it charged, which beats working it out.
      costUsd: usage ? (usage.cost ?? this.cost(usage.prompt_tokens, usage.completion_tokens)) : this.maxCost(request),
    };
  }
}
