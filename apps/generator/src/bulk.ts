import { closeSync, existsSync, openSync, statfsSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "@omj/database/node";
import { cleanDisplayText, structuralProblem, textHash } from "@omj/deduplication";
import { BudgetExceeded, type ChatClient, type ChatRequest, type PlanLimits } from "@omj/generation";
import { screenLocally } from "@omj/moderation";
import type { ConceptLibrary } from "@omj/prompts";
import { Rng, type Concept } from "@omj/shared";

/**
 * Fills a database of its own as fast as small local models allow. Only the free checks run: shape,
 * exact copies and the local word screen. Nothing here has been moderated, so every joke is stored
 * as "unchecked" and must go through a real moderator before it is put on a public site.
 */
export interface BulkSource {
  name: string;
  model: string;
  /** Requests in flight at once. */
  concurrency: number;
  /** Most jokes by this model the database may hold. The source stops for good once it is reached. */
  limit?: number;
  /** Jokes asked for in one request (default 10). */
  perRequest?: number;
  /** How long to hold off before the next request, and why. 0 means go ahead. */
  wait?(): { ms: number; why: string };
  /** Why this writer is finished for good, or "" while it is not. */
  finished?(): string;
  ask(subjects: Subject[], seed: number, signal: AbortSignal): Promise<string>;
}

export interface Subject {
  first: Concept;
  second?: Concept;
}

const PER_REQUEST = 10;

export function pickSubjects(seed: number, library: ConceptLibrary, count = PER_REQUEST): Subject[] {
  const rng = new Rng(seed);
  // Every other request pairs two subjects. There are about a thousand subjects, so on their own each
  // would be asked for nearly a thousand times and come back with many of the same jokes.
  const pairs = seed % 2 === 1;
  return Array.from({ length: count }, () => {
    const first = library.pick(rng);
    return pairs ? { first, second: library.pick(rng, undefined, [first]) } : { first };
  });
}

export function bulkPrompt(subjects: Subject[]): string {
  return `Write ${subjects.length} short, original, family-friendly one-line jokes, one about each subject below. One joke per line, under 25 words, numbered, nothing else.\n${numbered(subjects)}`;
}

const numbered = (subjects: Subject[]) =>
  subjects.map((s, i) => `${i + 1}. ${s.first.text}${s.second ? ` and ${s.second.text}` : ""}`).join("\n");

/** Numbered lines of an answer, with the subject each was about. Lines that only repeat the subject are dropped. */
export function readJokes(answer: string, subjects: Subject[]): { text: string; subject: Subject }[] {
  return answer.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)[.)]\s*(.+)$/.exec(line);
    const subject = match && subjects[Number(match[1]) - 1];
    if (!subject) return [];
    const text = cleanDisplayText(match[2]!);
    if (text.length > 300 || structuralProblem(text) || screenLocally(text).decision !== "safe") return [];
    return [{ text, subject }];
  });
}

export interface SourceStats {
  saved: number;
  asked: number;
  errors: number;
  lastError?: string;
  waiting?: string;
}

export interface BulkOptions {
  db: DatabaseSync;
  library: ConceptLibrary;
  sources: BulkSource[];
  target: number;
  seed: number;
  stopFile: string;
  signal: AbortSignal;
  maxRuntimeMs?: number;
  onProgress?: (total: number, bySource: Record<string, SourceStats>) => void;
  progressMs?: number;
  /** How long to wait after a failed request, so a sleeping computer is simply picked up again later. */
  retryMs?: number;
  /** Ends a writer after this many failed requests in a row. Without it, writers never give up. */
  giveUpAfter?: number;
}

export async function fillInBulk(options: BulkOptions): Promise<{ total: number; reason: string }> {
  const { db, library, sources, target, signal } = options;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO jokes (text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at)
     VALUES (?, ?, ?, ?, ?, ?, 'unchecked', ?, ?)`,
  );
  const published = () => db.prepare("SELECT value FROM counters WHERE name = 'published'").get()!.value as number;
  const stats: Record<string, SourceStats> = Object.fromEntries(sources.map((s) => [s.name, { saved: 0, asked: 0, errors: 0 }]));
  const byModel = db.prepare("SELECT COUNT(*) AS n FROM jokes WHERE model = ?");
  const written = new Map(sources.filter((s) => s.limit !== undefined).map((s) => [s, byModel.get(s.model)!.n as number]));
  const full = (source: BulkSource) => source.limit !== undefined && written.get(source)! >= source.limit;
  const stop = new AbortController();
  let reason = "";
  const end = (why: string) => {
    reason ||= why;
    stop.abort();
  };
  signal.addEventListener("abort", () => end("interrupted"), { once: true });
  if (signal.aborted) end("interrupted");

  let total = published();
  let next = options.seed;
  const deadline = Date.now() + (options.maxRuntimeMs ?? Infinity);
  const checkLimits = () => {
    if (total >= target) end("target reached");
    else if (existsSync(options.stopFile)) end("STOP file");
    else if (Date.now() > deadline) end("time is up");
  };
  const pause = (ms: number) =>
    new Promise<void>((done) => {
      const finish = () => {
        clearTimeout(timer);
        stop.signal.removeEventListener("abort", finish);
        done();
      };
      const timer = setTimeout(finish, ms);
      stop.signal.addEventListener("abort", finish, { once: true });
    });

  const save = (source: BulkSource, seed: number, jokes: ReturnType<typeof readJokes>) =>
    transaction(db, () => {
      const now = new Date().toISOString();
      // Another process may be adding to the same database.
      total = published();
      for (const { text, subject } of jokes) {
        if (total >= target || full(source)) return;
        const meta = JSON.stringify({ seed, concepts: [subject.first.text, subject.second?.text].filter(Boolean) });
        const added = insert.run(text, textHash(text), subject.first.category, source.model, subject.second ? "bulk_pair" : "bulk_single", meta, now, now).changes;
        total += Number(added);
        stats[source.name]!.saved += Number(added);
        if (written.has(source)) written.set(source, written.get(source)! + Number(added));
      }
    });

  const failures = new Map<BulkSource, number>();
  const work = async (source: BulkSource) => {
    while (!stop.signal.aborted) {
      checkLimits();
      if (stop.signal.aborted) return;
      if (full(source)) {
        stats[source.name]!.waiting = `finished its ${source.limit!.toLocaleString()} jokes`;
        return;
      }
      const over = source.finished?.() || (failures.get(source)! >= (options.giveUpAfter ?? Infinity) ? "too many failures in a row" : "");
      if (over) {
        stats[source.name]!.waiting = over;
        return;
      }
      const hold = source.wait?.();
      if (hold && hold.ms > 0) {
        stats[source.name]!.waiting = hold.why;
        // Looks up at least once a minute, so a stop request or a reached target is noticed.
        await pause(Math.min(hold.ms, 60_000));
        continue;
      }
      delete stats[source.name]!.waiting;
      const seed = next++;
      const subjects = pickSubjects(seed, library, source.perRequest);
      let answer: string;
      try {
        answer = await source.ask(subjects, seed, AbortSignal.any([stop.signal, AbortSignal.timeout(180_000)]));
      } catch (error) {
        if (stop.signal.aborted) return;
        if (source.finished?.()) continue;
        failures.set(source, (failures.get(source) ?? 0) + 1);
        stats[source.name]!.errors++;
        stats[source.name]!.lastError = (error as Error).message.slice(0, 200);
        await pause(options.retryMs ?? 15_000);
        continue;
      }
      failures.set(source, 0);
      stats[source.name]!.asked += subjects.length;
      save(source, seed, readJokes(answer, subjects));
    }
  };

  const report = setInterval(() => options.onProgress?.(total, stats), options.progressMs ?? 60_000);
  try {
    await Promise.all(sources.flatMap((s) => Array.from({ length: s.concurrency }, () => work(s))));
  } finally {
    clearInterval(report);
    // A failed save ends one worker; this ends the rest.
    stop.abort();
  }
  options.onProgress?.(total, stats);
  return { total, reason: reason || "every writer reached its limit" };
}

async function post(url: string, body: object, signal: AbortSignal): Promise<any> {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** A computer running Ollama. */
export function ollamaSource(name: string, baseUrl: string, model: string): BulkSource {
  return {
    // Ollama answers one at a time by default, so a second request only keeps its queue from running dry.
    name, model: `ollama/${model}`, concurrency: 2,
    async ask(subjects, seed, signal) {
      const body = await post(`${baseUrl}/api/chat`, { model, stream: false, options: { temperature: 1, num_predict: 400, seed }, messages: [{ role: "user", content: bulkPrompt(subjects) }] }, signal);
      return String(body.message?.content ?? "");
    },
  };
}

/** The server inside the Ollama app, run directly because it can work on many requests together. */
export function llamaServerSource(name: string, modelFile: string, model: string, logFile: string, port = 11600): BulkSource & { close(): void } {
  const server = "/Applications/Ollama.app/Contents/Resources/llama-server";
  const concurrency = 16;
  let child: ChildProcess | undefined;
  let closed = false;
  const start = () => {
    if (closed || (child && child.exitCode === null && child.signalCode === null)) return;
    const log = openSync(logFile, "w");
    // "nice" lets everything else on this computer go first.
    child = spawn("nice", ["-n", "10", server, "--model", modelFile, "--host", "127.0.0.1", "--port", String(port), "--offline", "-ngl", "99", "-np", String(concurrency), "-c", String(concurrency * 1024), "-b", "2048", "-ub", "1024", "-fa", "on", "--log-verbosity", "1"], { stdio: ["ignore", log, log] });
    child.on("error", () => {});
    closeSync(log);
  };
  start();
  return {
    name, model: `ollama/${model}`, concurrency,
    async ask(subjects, seed, signal) {
      start();
      // It takes a few seconds to load the model, and refuses requests until then.
      for (let i = 0; ; i++) {
        const ready = await fetch(`http://127.0.0.1:${port}/health`, { signal }).then((r) => r.ok, () => false);
        if (ready) break;
        if (i === 60) throw new Error("llama-server did not start");
        await new Promise((done) => setTimeout(done, 500));
      }
      const body = await post(`http://127.0.0.1:${port}/v1/chat/completions`, { temperature: 1, top_k: 40, top_p: 0.95, max_tokens: 400, seed: seed % 2 ** 32, messages: [{ role: "user", content: bulkPrompt(subjects) }] }, signal);
      return String(body.choices?.[0]?.message?.content ?? "");
    },
    close() {
      closed = true;
      child?.kill();
    },
  };
}

/** Share of each plan limit that bulk writing may fill, counting everything else the person uses the plan for. */
export interface PlanCaps {
  fiveHour: number;
  weekly: number;
}

const WRITER_SYSTEM = `You write short, original, family-friendly jokes. Each has a setup and a twist that makes sense, and the twist comes last. Avoid stock jokes, therapy jokes and breakup jokes. Vary the form. Write the list straight away, with no drafting. Reply with only the numbered jokes, one per line, under 25 words each.`;

export const writerRequest = (subjects: Subject[]) => ({
  messages: [{ role: "system" as const, content: WRITER_SYSTEM }, { role: "user" as const, content: `One joke about each subject:\n${numbered(subjects)}` }],
  temperature: 1, maxTokens: subjects.length * 80,
});

/** A paid service. Its client must be budgeted: once the budget is used up, it is not asked again. */
export function paidSource(name: string, client: ChatClient, concurrency: number, thinkingRoom = 0): BulkSource {
  let finished = "";
  return {
    name, model: client.id, concurrency, perRequest: 50,
    finished: () => finished,
    async ask(subjects, seed, signal) {
      const request = writerRequest(subjects);
      try {
        return (await client.chat({ ...request, maxTokens: request.maxTokens + thinkingRoom, seed: seed % 2 ** 31, signal })).text;
      } catch (error) {
        if (error instanceof BudgetExceeded) finished = "its spending cap is used up";
        throw error;
      }
    },
  };
}

/**
 * Claude on the person's own plan. `wait` says to hold off once a plan limit is as full as `caps` allows, until
 * that limit resets. Ask it before every `chat`.
 */
export function planPaced(makeClient: (onLimits: (limits: PlanLimits) => void) => ChatClient, caps: PlanCaps, now = Date.now) {
  let limits: PlanLimits | undefined;
  let failedUntil = 0;
  // Until the first answer has said how full the plan is, only one request may go out.
  let probing = false;
  const client = makeClient((l) => (limits = { ...limits, ...l }));
  return {
    id: client.id,
    wait(): { ms: number; why: string } {
      for (const [key, cap, label] of [["five_hour", caps.fiveHour, "5-hour"], ["seven_day", caps.weekly, "weekly"]] as const) {
        const limit = limits?.[key];
        if (!limit || limit.utilization < cap) continue;
        // A minute late, so that the reset has really happened. What was read before it no longer counts.
        if (now() < limit.resetsAt + 60_000) return { ms: limit.resetsAt + 60_000 - now(), why: `${label} limit ${Math.round(limit.utilization * 100)}% full, resets ${new Date(limit.resetsAt).toLocaleString()}` };
        limits = undefined;
      }
      if (now() < failedUntil) return { ms: failedUntil - now(), why: "last request failed" };
      if (!limits && probing) return { ms: 2_000, why: "checking the plan's limits" };
      probing = true;
      return { ms: 0, why: "" };
    },
    async chat(request: ChatRequest): Promise<string> {
      try {
        const { text } = await client.chat(request);
        // Without a reading there is no way to stay under the caps.
        if (!limits) throw new Error("Claude did not say how full the plan is");
        return text;
      } catch (error) {
        failedUntil = now() + 10 * 60_000;
        throw error;
      } finally {
        probing = false;
      }
    },
  };
}

export function claudeSource(name: string, makeClient: (onLimits: (limits: PlanLimits) => void) => ChatClient, caps: PlanCaps, concurrency: number, now = Date.now): BulkSource {
  const plan = planPaced(makeClient, caps, now);
  return { name, model: plan.id, concurrency, perRequest: 50, wait: plan.wait, ask: (subjects, _seed, signal) => plan.chat({ ...writerRequest(subjects), signal }) };
}

export const freeGigabytes = (path: string) => {
  const { bavail, bsize } = statfsSync(path);
  return (bavail * bsize) / 1e9;
};
