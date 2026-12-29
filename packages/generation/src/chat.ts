export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}
export interface ChatRequest {
  messages: ChatMessage[];
  temperature: number;
  maxTokens: number;
  seed?: number;
  /** Asks the provider to constrain its answer to this JSON Schema. */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  signal?: AbortSignal;
}
export interface ChatResponse {
  text: string;
  truncated: boolean;
  inputTokens?: number;
  outputTokens?: number;
  durationMs: number;
  costUsd: number;
}

/** One model at one provider. Generation, moderation and duplicate judging all go through this. */
export interface ChatClient {
  readonly id: string;
  readonly provider: string;
  /** The most a request could cost, used to reserve budget before sending it. */
  maxCost(request: ChatRequest): number;
  chat(request: ChatRequest): Promise<ChatResponse>;
  /**
   * How much more likely the model is to begin its answer with the first option than the second, as
   * a difference of log probabilities. Only for providers that report token probabilities.
   */
  lean?(request: ChatRequest, options: readonly [string, string]): Promise<number>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly options: {
      retryable: boolean;
      retryAfterMs?: number;
      /** The provider may have done (and billed) the work even though no answer arrived. */
      maybeBilled?: boolean;
    },
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface HttpOptions {
  url: string;
  body: unknown;
  headers?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/** Posts JSON and turns every failure into a ProviderError that says whether to retry. */
export async function postJson(label: string, o: HttpOptions): Promise<unknown> {
  const timeout = AbortSignal.timeout(o.timeoutMs);
  let response: Response;
  let body: string;
  try {
    response = await (o.fetch ?? fetch)(o.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...o.headers },
      body: JSON.stringify(o.body),
      signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
    });
    body = await response.text();
  } catch (error) {
    if (o.signal?.aborted) throw o.signal.reason;
    const refused = (error as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED";
    throw new ProviderError(`${label}: ${refused ? "connection refused" : (error as Error).message}`, { retryable: true, maybeBilled: !refused });
  }
  if (!response.ok) {
    const { status } = response;
    const seconds = Number(response.headers.get("retry-after"));
    throw new ProviderError(`${label}: HTTP ${status} ${body.slice(0, 200)}`, {
      retryable: status === 408 || status === 409 || status === 429 || status >= 500,
      retryAfterMs: seconds > 0 ? seconds * 1000 : undefined,
    });
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new ProviderError(`${label}: response was not JSON`, { retryable: true, maybeBilled: true });
  }
}

export function badResponse(label: string, detail: string): ProviderError {
  return new ProviderError(`${label}: unexpected response (${detail})`, { retryable: true, maybeBilled: true });
}
