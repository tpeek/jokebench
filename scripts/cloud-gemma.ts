// gemma4:26b on OpenRouter, on one chosen host, as a judge that reports how strongly it leans to either joke.
import type { ChatClient, ChatRequest } from "@omj/generation";

// About three times what the dearest host charges for one call.
const WORST = 400 * 0.2e-6 + 5 * 1e-6;
/** What has been spent, and how to record more. The cap covers everything ever recorded there. */
export interface Purse { cap: number; spent(): number; add(usd: number): void }
export class OverCap extends Error {}

export class CloudGemma implements ChatClient {
  readonly provider = "openrouter";
  readonly id: string;
  private reserved = 0;
  /** Requests a second. Drops when the host says to slow down and creeps back up while it does not. */
  rate = 40;
  private nextAt = 0;
  private slowedAt = 0;
  problems = new Map<string, number>();
  times: number[] = [];
  constructor(private readonly host: string, private readonly purse: Purse) { this.id = `openrouter/gemma-4-26b/${host}`; }
  maxCost() { return WORST; }
  async chat(): Promise<never> { throw new Error("Not used."); }
  private async turn() {
    const at = Math.max(Date.now(), this.nextAt);
    this.nextAt = at + 1000 / this.rate;
    if (at > Date.now()) await new Promise((done) => setTimeout(done, at - Date.now()));
  }
  private slowDown() {
    // Requests already on their way are refused together: count that as one warning.
    if (Date.now() - this.slowedAt < 10_000) return;
    this.slowedAt = Date.now();
    this.rate = Math.max(1, this.rate * 0.7);
    this.nextAt = Math.max(this.nextAt, Date.now() + 10_000);
  }
  async lean(request: ChatRequest, [one, two]: readonly [string, string]): Promise<number> {
    const giveUp = Date.now() + 10 * 60_000;
    for (let attempt = 1; ; attempt++) {
      await this.turn();
      if (this.purse.spent() + this.reserved + WORST > this.purse.cap) throw new OverCap(`the $${this.purse.cap} cap`);
      this.reserved += WORST;
      let billed = WORST, problem: string, busy = false;
      const started = performance.now();
      try {
        const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST", headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "content-type": "application/json" }, signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({
            model: "google/gemma-4-26b-a4b-it", messages: request.messages, temperature: 0, max_tokens: 1, logprobs: true, top_logprobs: 20, reasoning: { enabled: false },
            provider: { only: [this.host], allow_fallbacks: false, require_parameters: true },
          }),
        });
        const body = (await response.json()) as { error?: { message: string }; usage?: { cost?: number }; choices?: { logprobs?: { content?: { top_logprobs?: { token: string; logprob: number }[] }[] } }[] };
        if (!response.ok || body.error) { billed = 0; busy = response.status === 429; problem = `HTTP ${response.status} ${body.error?.message.slice(0, 400)}`; }
        else {
          billed = body.usage?.cost ?? WORST;
          const top = body.choices?.[0]?.logprobs?.content?.[0]?.top_logprobs ?? [];
          const of = (option: string) => top.find((t) => t.token.trim() === option)?.logprob;
          const first = of(one), second = of(two);
          if (first !== undefined || second !== undefined) {
            this.rate = Math.min(60, this.rate + 0.01);
            this.times.push(performance.now() - started);
            const floor = Math.min(...top.map((t) => t.logprob));
            return (first ?? floor) - (second ?? floor);
          }
          problem = `no usable probabilities (${top.length} tokens listed: ${top.slice(0, 3).map((t) => JSON.stringify(t.token)).join(" ")})`;
        }
      } catch (error) { problem = String(error).slice(0, 100); } finally { this.reserved -= WORST; if (billed > 0) this.purse.add(billed); }
      this.problems.set(problem, (this.problems.get(problem) ?? 0) + 1);
      if (busy && Date.now() < giveUp) { this.slowDown(); attempt--; continue; }
      if (attempt >= 4) throw new Error(problem);
      await new Promise((done) => setTimeout(done, attempt * 1500));
    }
  }
}
