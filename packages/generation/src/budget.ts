import { ProviderError, type ChatClient, type ChatRequest, type ChatResponse } from "./chat.ts";

export class BudgetExceeded extends Error {
  constructor(readonly limit: string) {
    super(`Spending limit reached: ${limit}`);
    this.name = "BudgetExceeded";
  }
}

export interface SpendLedger {
  add(provider: string, usd: number): void;
  total(filter: { today?: boolean; provider?: string }): number;
}

export interface SpendLimits {
  totalUsd: number;
  dailyUsd: number;
  perProviderDailyUsd?: Record<string, number>;
  /** Limit for this run or job, on top of the overall ones. */
  jobUsd?: number;
}

/**
 * Checks limits against money already spent plus the worst case of every request in flight,
 * so concurrent requests cannot overshoot together.
 */
export class Budget {
  private reserved = new Map<string, number>();
  constructor(
    private readonly ledger: SpendLedger,
    private readonly limits: SpendLimits,
    private jobSpent = 0,
  ) {}

  reserve(provider: string, usd: number): void {
    if (usd === 0) return;
    const inFlight = [...this.reserved.values()].reduce((a, b) => a + b, 0);
    const mine = this.reserved.get(provider) ?? 0;
    const providerLimit = this.limits.perProviderDailyUsd?.[provider];
    const over = (spent: number, limit: number) => spent + usd > limit + 1e-9;
    if (over(this.ledger.total({}) + inFlight, this.limits.totalUsd)) throw new BudgetExceeded("total");
    if (this.limits.jobUsd !== undefined && over(this.jobSpent + inFlight, this.limits.jobUsd)) throw new BudgetExceeded("job");
    if (over(this.ledger.total({ today: true }) + inFlight, this.limits.dailyUsd)) throw new BudgetExceeded("daily");
    if (providerLimit !== undefined && over(this.ledger.total({ today: true, provider }) + mine, providerLimit)) throw new BudgetExceeded("daily");
    this.reserved.set(provider, mine + usd);
  }

  settle(provider: string, reserved: number, actual: number): void {
    if (reserved > 0) this.reserved.set(provider, Math.max(0, (this.reserved.get(provider) ?? 0) - reserved));
    if (actual > 0) {
      this.jobSpent += actual;
      this.ledger.add(provider, actual);
    }
  }
}

/** Puts every request made through a client under the budget. */
export class BudgetedClient implements ChatClient {
  readonly id: string;
  readonly provider: string;
  readonly lean?: ChatClient["lean"];
  constructor(
    private readonly inner: ChatClient,
    private readonly budget: Budget,
  ) {
    this.id = inner.id;
    this.provider = inner.provider;
    if (inner.lean) this.lean = (request, options) => this.spend(request, async () => ({ value: await inner.lean!(request, options), costUsd: inner.maxCost(request) })).then((r) => r.value);
  }
  maxCost(request: ChatRequest): number {
    return this.inner.maxCost(request);
  }
  chat(request: ChatRequest): Promise<ChatResponse> {
    return this.spend(request, () => this.inner.chat(request));
  }
  private async spend<T extends { costUsd: number }>(request: ChatRequest, send: () => Promise<T>): Promise<T> {
    const reserved = this.inner.maxCost(request);
    this.budget.reserve(this.provider, reserved);
    let actual = 0;
    try {
      const response = await send();
      actual = response.costUsd;
      return response;
    } catch (error) {
      // Any error that does not prove the request was refused may have been billed.
      if (!(error instanceof ProviderError) || error.options.maybeBilled) actual = reserved;
      throw error;
    } finally {
      this.budget.settle(this.provider, reserved, actual);
    }
  }
}
