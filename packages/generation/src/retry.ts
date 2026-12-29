import { ProviderError } from "./chat.ts";

export interface RetryOptions {
  retries: number;
  baseMs?: number;
  maxMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (error: ProviderError, delayMs: number) => void;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Retries retryable provider errors with jittered exponential backoff, honouring Retry-After. */
export async function withRetry<T>(work: () => Promise<T>, o: RetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof ProviderError) || !error.options.retryable || attempt >= o.retries) throw error;
      const ceiling = Math.min(o.maxMs ?? 60_000, (o.baseMs ?? 500) * 2 ** attempt);
      const delay = error.options.retryAfterMs ?? ceiling * (0.5 + Math.random() / 2);
      o.onRetry?.(error, delay);
      await (o.sleep ?? sleep)(delay, o.signal);
    }
  }
}
