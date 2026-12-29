import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { z } from "zod";
import { ProviderError, badResponse, type ChatClient, type ChatRequest, type ChatResponse } from "./chat.ts";

const resultSchema = z.object({
  is_error: z.boolean(),
  subtype: z.string(),
  result: z.string().optional(),
  stop_reason: z.string().nullish(),
  total_cost_usd: z.number(),
  usage: z.object({
    input_tokens: z.number(),
    output_tokens: z.number(),
    cache_creation_input_tokens: z.number().optional(),
    cache_read_input_tokens: z.number().optional(),
  }),
});

export interface ClaudeCliOptions {
  model: string;
  /** Path to the program, if `claude` is not on the PATH. */
  command?: string;
  /** Claude Code stops a call that passes this. It is also what each call reserves from the budget. */
  maxUsdPerCall: number;
  timeoutMs?: number;
  /** "low" stops Haiku from thinking first, which otherwise takes most of the tokens. */
  effort?: "low" | "medium" | "high";
  /** Told how full the plan's limits are after each call, when signed in with a subscription. */
  onLimits?: (limits: PlanLimits) => void;
}

export interface PlanLimit {
  /** From 0 to 1. */
  utilization: number;
  /** Milliseconds since 1970. */
  resetsAt: number;
}
export type PlanLimits = Partial<Record<"five_hour" | "seven_day", PlanLimit>>;

const window = z.object({ utilization: z.number(), resetsAt: z.number() }).transform((w) => ({ ...w, resetsAt: w.resetsAt * 1000 }));
const limitsSchema = z.object({
  type: z.literal("rate_limit_event"),
  rate_limit_info: z.object({ unifiedWindows: z.object({ five_hour: window.optional(), seven_day: window.optional() }) }),
});

/**
 * Runs the Claude Code command line with whatever login it already has, so no API key is needed.
 * Costs are what the same tokens would cost on the API. On a subscription they are not billed, but
 * they do count towards its usage limits, so they go through the budget like any other spending.
 *
 * The command line has no temperature, seed or token limit, so those settings have no effect here.
 */
export class ClaudeCliClient implements ChatClient {
  readonly provider = "claude-cli";
  readonly id: string;
  constructor(private readonly options: ClaudeCliOptions) {
    this.id = `claude-cli/${options.model}`;
  }
  maxCost(): number {
    return this.options.maxUsdPerCall;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const { model, command = "claude", maxUsdPerCall, timeoutMs = 120_000, effort, onLimits } = this.options;
    const system = request.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const prompt = request.messages.filter((m) => m.role !== "system").map((m) => m.content).join("\n\n");
    const started = performance.now();
    const { code, stdout, stderr } = await run(
      command,
      [
        "-p", "--model", model, "--system-prompt", system,
        // Only the event stream reports the plan's limits.
        ...(onLimits ? ["--output-format", "stream-json", "--verbose"] : ["--output-format", "json"]),
        ...(effort ? ["--effort", effort] : []),
        // Plain text in, plain text out: no tools, settings, skills, servers or saved sessions.
        "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
        "--max-budget-usd", String(maxUsdPerCall),
      ],
      prompt, timeoutMs, request.signal,
    );
    let raw: unknown;
    try {
      if (onLimits) {
        const events = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
        for (const event of events) {
          const limits = limitsSchema.safeParse(event);
          if (limits.success) onLimits(limits.data.rate_limit_info.unifiedWindows);
        }
        raw = events.findLast((e) => e.type === "result");
        if (raw === undefined) throw new Error("no result");
      } else raw = JSON.parse(stdout);
    } catch {
      throw new ProviderError(`${this.id}: ${(stderr || stdout || `exit code ${code}`).trim().slice(0, 300)}`, { retryable: false, maybeBilled: true });
    }
    const parsed = resultSchema.safeParse(raw);
    if (!parsed.success) throw badResponse(this.id, z.prettifyError(parsed.error));
    const { is_error, subtype, result, stop_reason, total_cost_usd, usage } = parsed.data;
    if (is_error || result === undefined) {
      // Login and usage-limit problems do not go away by asking again.
      throw new ProviderError(`${this.id}: ${result ?? subtype}`, { retryable: false, maybeBilled: total_cost_usd > 0 });
    }
    return {
      text: result,
      truncated: stop_reason === "max_tokens",
      inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
      outputTokens: usage.output_tokens,
      durationMs: performance.now() - started,
      costUsd: total_cost_usd,
    };
  }
}

function run(command: string, args: string[], input: string, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // CLAUDECODE marks a session running inside another one. This is a separate one-off call.
    const { CLAUDECODE: _, ...env } = process.env;
    const child = spawn(command, args, { cwd: tmpdir(), env: { ...env, MAX_THINKING_TOKENS: "0" }, stdio: "pipe", timeout: timeoutMs, signal });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (signal?.aborted) return reject(signal.reason);
      const message = error.code === "ENOENT" ? `"${command}" was not found. Install Claude Code, or set CLAUDE_CLI to its path.` : error.message;
      reject(new ProviderError(message, { retryable: false }));
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    // The program may exit before reading its input, for example when it is not signed in.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
