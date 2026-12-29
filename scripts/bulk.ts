// Writes jokes as fast as small local models can, into data/local/bulk.sqlite. Runs until --count is
// reached; stop it with Ctrl+C or by creating data/local/STOP, and run it again to carry on.
// Usage: npm run bulk -- [--count 1000000] [--max-minutes N] [--remote http://address:11434] [--no-local]
//        [--claude] [--five-hour-cap 60] [--weekly-cap 60] [--claude-calls 3]   Haiku on your Claude plan, up to those percentages
//        [--min-battery 50]   Stop if this Mac is running on battery and drops below that percentage
//        [--give-up-after 10]   End a writer after that many failed requests in a row
//        [--openrouter MODEL] [--openrouter-usd 4] [--openrouter-jokes N]   A paid model, up to that much in all. Needs OPENROUTER_API_KEY
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { openDatabase } from "@omj/database/node";
import { Budget, BudgetedClient, ClaudeCliClient, type SpendLedger } from "@omj/generation";
import { ConceptLibrary } from "@omj/prompts";
import { claudeSource, fillInBulk, paidSource, freeGigabytes, llamaServerSource, ollamaSource, type BulkSource } from "../apps/generator/src/bulk.ts";
import { openRouter } from "../apps/generator/src/openrouter.ts";
import { fromRoot } from "../apps/generator/src/setup.ts";
import { WorkerStore } from "../apps/generator/src/store.ts";

const { values } = parseArgs({
  options: {
    count: { type: "string", default: "1000000" }, "max-minutes": { type: "string" }, remote: { type: "string", multiple: true, default: [] },
    "no-local": { type: "boolean" }, claude: { type: "boolean" }, "five-hour-cap": { type: "string", default: "60" }, "weekly-cap": { type: "string", default: "60" }, "claude-calls": { type: "string", default: "3" },
    openrouter: { type: "string" }, "openrouter-usd": { type: "string", default: "4" }, "openrouter-jokes": { type: "string" }, database: { type: "string", default: "data/local/bulk.sqlite" }, "min-battery": { type: "string" }, "give-up-after": { type: "string" },
  },
});
const MODEL = "llama3.2:1b-instruct-q4_K_M";
const target = Number(values.count);
const minutes = values["max-minutes"] === undefined ? undefined : Number(values["max-minutes"]);
if (!Number.isInteger(target) || target < 1 || (minutes !== undefined && !(minutes > 0))) throw new Error("--count and --max-minutes must be positive numbers.");
const stopFile = fromRoot("data/local/STOP");
if (existsSync(stopFile)) throw new Error("data/local/STOP exists. Delete it to start.");

const store = new WorkerStore(openDatabase(fromRoot(values.database)));
store.claimKind("real");
if (freeGigabytes(fromRoot("data/local")) < 10) throw new Error("Less than 10 GB of disk space is free.");

const sources: BulkSource[] = values.remote.map((url, i) => ollamaSource(`remote${i + 1}`, url, MODEL));
let local: ReturnType<typeof llamaServerSource> | undefined;
if (!values["no-local"]) {
  const manifest = JSON.parse(readFileSync(`${homedir()}/.ollama/models/manifests/registry.ollama.ai/library/${MODEL.replace(":", "/")}`, "utf8")) as { layers: { mediaType: string; digest: string }[] };
  const digest = manifest.layers.find((l) => l.mediaType === "application/vnd.ollama.image.model")!.digest;
  local = llamaServerSource("local", `${homedir()}/.ollama/models/blobs/${digest.replace(":", "-")}`, MODEL, fromRoot("data/local/llama-server.log"));
  sources.push(local);
}
/** Counts one provider's spending only, so that each cap stands on its own. */
const only = (provider: string): SpendLedger => ({ add: (p, usd) => store.add(p, usd), total: ({ today }) => store.total({ today, provider }) });
if (values.openrouter) {
  const usd = Number(values["openrouter-usd"]);
  if (!(usd > 0 && usd <= 20)) throw new Error("--openrouter-usd must be between 0 and 20.");
  const client = await openRouter(values.openrouter, process.env.OPENROUTER_API_KEY);
  const limit = values["openrouter-jokes"] === undefined ? undefined : Number(values["openrouter-jokes"]);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error("--openrouter-jokes must be a whole number of at least 1.");
  sources.push({ ...paidSource("openrouter", new BudgetedClient(client, new Budget(only("openrouter"), { totalUsd: usd, dailyUsd: usd })), 8, client.thinkingRoom), limit });
}
if (values.claude) {
  const calls = Number(values["claude-calls"]);
  if (!Number.isInteger(calls) || calls < 1 || calls > 10) throw new Error("--claude-calls must be from 1 to 10.");
  const cap = (value: string) => {
    const n = Number(value) / 100;
    if (!(n > 0 && n <= 0.98)) throw new Error("Plan caps must be between 1 and 98.");
    return n;
  };
  // The plan's own limits are the real brake. These, at API prices, catch anything that goes wrong with it.
  const budget = new Budget(only("claude-cli"), { totalUsd: 30, dailyUsd: 20 });
  sources.push(claudeSource("haiku", (onLimits) => new BudgetedClient(new ClaudeCliClient({ model: "claude-haiku-5-5", maxUsdPerCall: 0.03, effort: "low", onLimits }), budget),
    { fiveHour: cap(values["five-hour-cap"]), weekly: cap(values["weekly-cap"]) }, calls));
}
if (sources.length === 0) throw new Error("Nothing to write with: give a --remote address or leave out --no-local.");
process.on("exit", () => local?.close());
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.abort());

/** Percentage left, or 100 while plugged in. */
function battery(): number {
  const text = execFileSync("pmset", ["-g", "batt"], { encoding: "utf8" });
  return text.includes("'AC Power'") ? 100 : Number(/(\d+)%/.exec(text)?.[1] ?? 100);
}
const minBattery = values["min-battery"] === undefined ? undefined : Number(values["min-battery"]);
if (minBattery !== undefined && !(minBattery >= 1 && minBattery <= 99)) throw new Error("--min-battery must be from 1 to 99.");
if (minBattery !== undefined && battery() < minBattery) throw new Error("The battery is already below --min-battery. Plug in first.");

const started = Date.now();
const before = store.published();
let lastTotal = before;
let lastTime = started;
const { total, reason } = await fillInBulk({
  db: store.db, library: ConceptLibrary.load(), sources, target, stopFile, signal: stop.signal,
  seed: Math.floor(Math.random() * 2 ** 40),
  giveUpAfter: values["give-up-after"] === undefined ? undefined : Number(values["give-up-after"]),
  maxRuntimeMs: minutes === undefined ? undefined : minutes * 60_000,
  onProgress(now, by) {
    if (freeGigabytes(fromRoot("data/local")) < 5) stop.abort();
    if (minBattery !== undefined && battery() < minBattery) {
      console.log(`On battery and below ${minBattery}%, so stopping.`);
      stop.abort();
    }
    const rate = (now - lastTotal) / Math.max(0.001, (Date.now() - lastTime) / 1000);
    lastTotal = now;
    lastTime = Date.now();
    const line = `${new Date().toLocaleString()}  ${now.toLocaleString()} of ${target.toLocaleString()}  ${rate.toFixed(1)}/s  ${rate > 0 ? `${((target - now) / rate / 3600).toFixed(1)} hours left` : "stalled"}  ${Object.entries(by).map(([n, s]) => `${n}: ${s.saved} saved of ${s.asked} asked, ${s.errors} errors${s.lastError ? ` (last: ${s.lastError})` : ""}${s.waiting ? `, paused: ${s.waiting}` : ""}`).join("; ")}`;
    console.log(line);
    writeFileSync(fromRoot(values.database).replace(/\.sqlite$/, "-status.txt"), line + "\n");
  },
});
local?.close();
console.log(`Stopped: ${reason}. ${(total - before).toLocaleString()} added in ${((Date.now() - started) / 60_000).toFixed(1)} minutes, ${total.toLocaleString()} in total.`);
store.db.close();
