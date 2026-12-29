import { describe, expect, it } from "vitest";
import { Budget, BudgetExceeded, BudgetedClient, LlmJokeGenerator, OllamaClient, OpenAICompatibleClient, ProviderError, parseCandidates, withRetry, type SpendLedger } from "@omj/generation";
import { ConceptLibrary, buildPrompt, effectiveBatchSize } from "@omj/prompts";
import { CATEGORIES, Rng, STRATEGIES } from "@omj/shared";
import { parseConfig } from "../../apps/generator/src/config.ts";

const library = ConceptLibrary.load();

function reply(body: unknown, status = 200, headers: Record<string, string> = {}) {
  const calls: { url: string; body: any; headers: Headers }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(init.body as string), headers: new Headers(init.headers) });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
  }) as unknown as typeof fetch;
  return { fake, calls };
}
const ask = { messages: [{ role: "user" as const, content: "hi" }], temperature: 1, maxTokens: 100, seed: 7 };

describe("seeded randomness", () => {
  it("repeats for the same seed and differs for another", () => {
    const draw = (seed: number) => { const r = new Rng(seed); return Array.from({ length: 20 }, () => r.int(1000)); };
    expect(draw(5)).toEqual(draw(5));
    expect(draw(5)).not.toEqual(draw(6));
  });
  it("follows weights and never picks a zero weight", () => {
    const r = new Rng(1);
    const counts = { a: 0, b: 0, c: 0 };
    for (let i = 0; i < 10_000; i++) counts[r.weighted({ a: 3, b: 1, c: 0 })]++;
    expect(counts.c).toBe(0);
    expect(counts.a / counts.b).toBeGreaterThan(2.7);
    expect(counts.a / counts.b).toBeLessThan(3.3);
  });
});

describe("prompts", () => {
  it("loads over a thousand concepts in every category", () => {
    expect(library.size).toBeGreaterThan(1000);
    for (const c of CATEGORIES) expect(library.list(c).length).toBeGreaterThan(40);
  });
  it.each(STRATEGIES)("%s is reproducible and asks for a family-friendly joke", (strategy) => {
    const build = (seed: number) => buildPrompt({ strategy, seed, batchSize: 1, library, rewriteSource: "A draft." });
    expect(build(42)).toEqual(build(42));
    expect(build(42).turns.at(-1)).toContain("family-friendly joke");
  });
  it("gives every joke in a batch its own subject", () => {
    const { briefs, turns } = buildPrompt({ strategy: "single_concept", seed: 8, batchSize: 5, library });
    const subjects = briefs.map((b) => b.concepts[0]!.text);
    expect(new Set(subjects).size).toBe(5);
    subjects.forEach((s, i) => expect(turns[0]).toContain(`Brief ${i + 1}\nSubject: ${s}`));
  });
  it("asks for JSON only in batches, and keeps multi-turn strategies at one", () => {
    expect(buildPrompt({ strategy: "generic", seed: 1, batchSize: 5, library }).turns[0]).toContain("exactly 5");
    expect(buildPrompt({ strategy: "generic", seed: 1, batchSize: 1, library }).turns[0]).not.toContain("JSON");
    expect(effectiveBatchSize("punchline_first", 10)).toBe(1);
    expect(effectiveBatchSize("dual_concept", 10)).toBe(10);
  });
  it("feeds the first answer into the second turn word for word", async () => {
    const seen: string[] = [];
    const generator = new LlmJokeGenerator({
      id: "x", provider: "x", maxCost: () => 0,
      chat: async (r) => { seen.push(r.messages.at(-1)!.content); return { text: "It cost $& and $1.", truncated: false, durationMs: 1, costUsd: 0.5 }; },
    });
    const spec = buildPrompt({ strategy: "punchline_first", seed: 3, batchSize: 1, library });
    const result = await generator.generate({ spec, temperature: 1, maxTokens: 50 });
    expect(seen[1]).toContain("It cost $& and $1.");
    expect(result.costUsd).toBe(1);
  });
});

describe("reading model answers", () => {
  it.each([
    ['{"jokes": ["One.", "Two."]}', 2, ["One.", "Two."]],
    ['```json\n["One.", "Two."]\n```', 2, ["One.", "Two."]],
    ['Here you go: {"jokes": ["One.", " "]}', 2, ["One."]],
    ["1. First joke\nwith a second line\n2. Second", 2, ["First joke\nwith a second line", "Second"]],
    ["First.\n\nSecond.", 2, ["First.", "Second."]],
    ["Setup?\n\nPunchline.", 1, ["Setup?\n\nPunchline."]],
    ["", 1, []],
  ])("%j", (text, size, expected) => expect(parseCandidates(text, size)).toEqual(expected));
});

describe("providers", () => {
  it("speaks Ollama's chat API", async () => {
    const { fake, calls } = reply({ message: { content: "Joke." }, done_reason: "length", prompt_eval_count: 11, eval_count: 4 });
    const r = await new OllamaClient({ model: "m", think: false, fetch: fake }).chat(ask);
    expect(r).toMatchObject({ text: "Joke.", truncated: true, inputTokens: 11, outputTokens: 4, costUsd: 0 });
    expect(calls[0]!.url).toBe("http://localhost:11434/api/chat");
    expect(calls[0]!.body).toMatchObject({ model: "m", stream: false, think: false, options: { num_predict: 100, seed: 7 } });
  });
  it("measures which answer an Ollama model leans to, also under a budget", async () => {
    const answer = (top: object[]) => reply({ message: { content: "2" }, logprobs: [{ token: "2", logprob: -0.1, top_logprobs: top }] });
    const { fake, calls } = answer([{ token: "2", logprob: -0.1 }, { token: " 1", logprob: -2.1 }, { token: "x", logprob: -9 }]);
    const client = new BudgetedClient(new OllamaClient({ model: "m", fetch: fake }), new Budget({ add: () => {}, total: () => 0 }, { totalUsd: 0, dailyUsd: 0 }));
    expect(await client.lean!(ask, ["1", "2"])).toBeCloseTo(-2);
    expect(calls[0]!.body).toMatchObject({ logprobs: true, options: { num_predict: 1 } });
    expect(await new OllamaClient({ model: "m", fetch: answer([{ token: "1", logprob: -0.5 }, { token: "x", logprob: -4 }]).fake }).lean(ask, ["1", "2"])).toBeCloseTo(3.5);
    await expect(new OllamaClient({ model: "m", fetch: answer([{ token: "x", logprob: -1 }]).fake }).lean(ask, ["1", "2"])).rejects.toThrow("neither");
  });
  const priced = (fake: typeof fetch) => new OpenAICompatibleClient({ provider: "p", model: "m", baseUrl: "https://x.test/v1/", apiKey: "k", price: { input: 1, output: 2 }, fetch: fake });
  it("speaks the OpenAI-compatible API and prices the answer", async () => {
    const { fake, calls } = reply({ choices: [{ message: { content: "Joke." }, finish_reason: "stop" }], usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000 } });
    const r = await priced(fake).chat(ask);
    expect(r).toMatchObject({ text: "Joke.", truncated: false, costUsd: 2 });
    expect(calls[0]!.url).toBe("https://x.test/v1/chat/completions");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer k");
  });
  it("assumes the worst price when usage is missing", async () => {
    const client = priced(reply({ choices: [{ message: { content: "J" } }] }).fake);
    expect((await client.chat(ask)).costUsd).toBe(client.maxCost(ask));
  });
  it.each([[429, true], [503, true], [401, false], [404, false]])("HTTP %i: retryable %s", async (status, retryable) => {
    const error = await priced(reply("no", status, { "retry-after": "3" }).fake).chat(ask).catch((e) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.options).toMatchObject({ retryable, retryAfterMs: 3000 });
  });
  it("rejects answers of the wrong shape", async () => {
    await expect(priced(reply({ nope: 1 }).fake).chat(ask)).rejects.toThrow("unexpected response");
    await expect(priced(reply("<html>").fake).chat(ask)).rejects.toThrow("not JSON");
  });
});

describe("retries", () => {
  it("backs off, honours Retry-After and gives up", async () => {
    const delays: number[] = [];
    let calls = 0;
    const work = async () => { calls++; throw new ProviderError("busy", { retryable: true, retryAfterMs: calls === 1 ? 9000 : undefined }); };
    await expect(withRetry(work, { retries: 3, baseMs: 100, sleep: async (ms) => void delays.push(ms) })).rejects.toThrow("busy");
    expect(calls).toBe(4);
    expect(delays[0]).toBe(9000);
    expect(delays[2]).toBeGreaterThanOrEqual(200);
    expect(delays[2]).toBeLessThanOrEqual(400);
  });
  it("does not retry what cannot succeed", async () => {
    let calls = 0;
    await expect(withRetry(async () => { calls++; throw new ProviderError("bad key", { retryable: false }); }, { retries: 3 })).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe("budget", () => {
  const ledger = (): SpendLedger & { spent: number } => ({ spent: 0, add(_p, usd) { this.spent += usd; }, total() { return this.spent; } });
  it("counts requests in flight", () => {
    const b = new Budget(ledger(), { totalUsd: 1, dailyUsd: 1 });
    b.reserve("p", 0.6);
    expect(() => b.reserve("p", 0.6)).toThrow(BudgetExceeded);
    b.settle("p", 0.6, 0.1);
    expect(() => b.reserve("p", 0.6)).not.toThrow();
  });
  it.each([
    [{ totalUsd: 0, dailyUsd: 9 }, "total"], [{ totalUsd: 9, dailyUsd: 0 }, "daily"],
    [{ totalUsd: 9, dailyUsd: 9, jobUsd: 0 }, "job"], [{ totalUsd: 9, dailyUsd: 9, perProviderDailyUsd: { p: 0 } }, "daily"],
  ])("enforces %j", (limits, name) => {
    expect(() => new Budget(ledger(), limits).reserve("p", 0.01)).toThrow(name);
  });
  it("never limits free models", () => expect(() => new Budget(ledger(), { totalUsd: 0, dailyUsd: 0 }).reserve("ollama", 0)).not.toThrow());
  it("charges a timed-out request in full but a refused one nothing", async () => {
    const run = async (maybeBilled: boolean) => {
      const l = ledger();
      const client = new BudgetedClient({ id: "x", provider: "x", maxCost: () => 0.3, chat: async () => { throw new ProviderError("x", { retryable: true, maybeBilled }); } }, new Budget(l, { totalUsd: 1, dailyUsd: 1 }));
      await client.chat(ask).catch(() => {});
      return l.spent;
    };
    expect(await run(true)).toBe(0.3);
    expect(await run(false)).toBe(0);
  });
});

describe("configuration", () => {
  const real = (price: object, extra = {}) => ({
    kind: "real", database: ":memory:", models: [{ provider: "openai-compatible", name: "p", model: "m", baseUrl: "https://api.example.com/v1", price }],
    moderation: { primary: { provider: "ollama", model: "m" } }, embeddings: { provider: "ollama", model: "e" }, ...extra,
  });
  it("refuses remote providers unless they are allowed and priced", () => {
    expect(() => parseConfig(real({ input: 1, output: 1 }))).toThrow("allowPaidProviders");
    expect(() => parseConfig(real({ input: 0, output: 0 }, { allowPaidProviders: true }))).toThrow("real price");
    expect(parseConfig(real({ input: 1, output: 1 }, { allowPaidProviders: true })).spending.totalUsd).toBe(0);
  });
  it("refuses mock checks for real jokes", () => {
    const config = { ...real({ input: 1, output: 1 }, { allowPaidProviders: true }), moderation: { primary: { provider: "mock" } }, embeddings: { provider: "lexical" } };
    expect(() => parseConfig(config)).toThrow(/moderation model[\s\S]*embedding model/);
  });
  it("refuses a key pasted in place of a variable name", () => {
    const c = real({ input: 1, output: 1 }, { allowPaidProviders: true });
    (c.models[0] as any).apiKeyEnv = "sk-abc123";
    expect(() => parseConfig(c)).toThrow("environment variable");
  });
});
