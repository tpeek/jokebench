import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { transaction } from "@omj/database/node";
import { asInts, textsToEmbed, toVectors } from "@omj/deduplication";
import { loadConfig, parseConfig, type GeneratorConfig } from "./config.ts";
import { rateJokes } from "./evaluate.ts";
import { rankBest } from "./rank.ts";
import { assemble, createEmbedder, fromRoot, openStore } from "./setup.ts";
import { exportSite } from "./site.ts";
import type { Job, WorkerStore } from "./store.ts";
import { Worker, type Log } from "./worker.ts";

const HELP = `Usage: npm run <command> -- [options]

generate      Generate, check and publish jokes
  --count N           Stop after N accepted jokes (default 100)
  --continuous        No target: run until a limit is reached, and wait out daily budgets
  --budget USD        Most this job may spend, within the configured limits
  --resume [ID]       Carry on with the latest unfinished job, or job ID
  --seed N            Seed for prompts (default: random)
  --batch N  --workers N  --max-minutes N
recheck       Retry candidates held while a service was down
evaluate      Score how funny published jokes are with the "humor" model, then compare the
              top scorers head to head to choose the best list
  --count N           Score at most N (default: all that are unscored)
  --budget USD        Most this run may spend, within the configured limits
  --rounds N          Play at most N head-to-head rounds (fewer calls, rougher order)
jobs          List recent jobs
deduplicate   Look for duplicates among published jokes
  --hide              Hide the newer joke of each pair
  --reindex           Rebuild embeddings with the configured model first
review        List reported jokes and unpublished candidates
  --keep ID           Clear reports and show the joke again
  --remove ID         Remove the joke
site:data     Write the published jokes and statistics to files for the website

All commands take --config FILE (default config/mock.json, which uses no AI model).
To stop every worker at once, create the file data/local/STOP.`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "config/mock.json" }, help: { type: "boolean" },
    count: { type: "string" }, continuous: { type: "boolean" }, budget: { type: "string" }, resume: { type: "boolean" },
    seed: { type: "string" }, batch: { type: "string" }, workers: { type: "string" }, "max-minutes": { type: "string" }, rounds: { type: "string" },
    hide: { type: "boolean" }, reindex: { type: "boolean" }, keep: { type: "string" }, remove: { type: "string" },
  },
});

function number(name: keyof typeof values, { min = 0, integer = true } = {}): number | undefined {
  const raw = values[name];
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) {
    throw new Error(`--${name} must be ${integer ? "a whole number" : "a number"} of at least ${min}.`);
  }
  return n;
}

function readConfig(): GeneratorConfig {
  const config = loadConfig(fromRoot(values.config));
  return parseConfig({
    ...config,
    database: fromRoot(config.database),
    batchSize: number("batch", { min: 1 }) ?? config.batchSize,
    workers: number("workers", { min: 1 }) ?? config.workers,
  });
}

function fileLog(config: GeneratorConfig): Log {
  const path = `${dirname(config.database)}/logs/generator.jsonl`;
  mkdirSync(dirname(path), { recursive: true });
  return (event, data) => {
    appendFileSync(path, JSON.stringify({ time: new Date().toISOString(), event, ...data }) + "\n");
    if (event !== "candidate" && event !== "job_started" && event !== "job_stopped") console.error(event, data ? JSON.stringify(data) : "");
  };
}

async function run(store: WorkerStore, config: GeneratorConfig, job: Job): Promise<void> {
  const { library, models, pipeline } = assemble(config, store, { maxUsd: number("budget", { integer: false }), spentUsd: job.cost_usd });
  const minutes = number("max-minutes", { integer: false });
  let reported = Date.now();
  const worker = new Worker({
    config, store, pipeline, models, library,
    continuous: values.continuous,
    maxRuntimeMs: minutes === undefined ? undefined : minutes * 60_000,
    stopFile: fromRoot("data/local/STOP"),
    log: fileLog(config),
    onProgress: (accepted) => {
      if (Date.now() - reported < 2_000) return;
      reported = Date.now();
      console.log(`${accepted}${job.target === null ? "" : ` of ${job.target}`} accepted`);
    },
  });
  let asked = false;
  const onSignal = () => {
    if (asked) return worker.abortNow();
    asked = true;
    console.error("\nFinishing what is in flight. Press Ctrl+C again to drop it.");
    worker.stop("interrupted");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const started = Date.now();
  const { reason, job: end } = await worker.run(job);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`Job ${end.id} ${end.status}: ${reason}. ${end.accepted} accepted, $${end.cost_usd.toFixed(4)} spent, ${seconds}s. ${store.published()} jokes published in total.`);
  if (end.status !== "completed") {
    console.log(`Resume with: npm run generate -- --config ${values.config} --resume ${end.id}`);
    // A distinct exit code lets a supervisor tell "paused by a limit" from "done".
    if (reason !== "interrupted" && reason !== "max_runtime") process.exitCode = 3;
  }
}

const commands: Record<string, () => Promise<void> | void> = {
  async generate() {
    const config = readConfig();
    const store = openStore(config);
    let job: Job | undefined;
    if (values.resume) {
      job = positionals[1] === undefined ? store.latestUnfinishedJob() : store.job(Number(positionals[1]));
      if (!job) throw new Error("There is no unfinished job to resume.");
      if (values.count) job = { ...job, target: number("count", { min: 1 })! };
    } else {
      const target = number("count", { min: 1 }) ?? (values.continuous || values.budget ? null : 100);
      job = store.createJob(config, number("seed") ?? Math.floor(Math.random() * 2 ** 32), target);
    }
    await run(store, config, job);
  },

  async recheck() {
    const config = readConfig();
    const store = openStore(config);
    const before = store.heldCandidates().length;
    if (before === 0) return console.log("Nothing is being held.");
    const worker = new Worker({ config, store, ...assemble(config, store), log: fileLog(config) });
    const { reason } = await worker.run(store.createJob(config, 0, null), { recheckOnly: true });
    console.log(`${before - store.heldCandidates().length} of ${before} held candidates settled (${reason}).`);
  },

  async evaluate() {
    const config = readConfig();
    const store = openStore(config);
    const { humor, ranker } = assemble(config, store, { maxUsd: number("budget", { integer: false }) });
    if (!humor || !ranker) throw new Error(`${values.config} has no "humor" model to rate jokes with.`);
    let shown = Date.now();
    const { rated, failed, stopped } = await rateJokes(store.db, humor, {
      limit: number("count", { min: 1 }),
      onRated: (done, total) => {
        if (Date.now() - shown < 5_000) return;
        shown = Date.now();
        console.log(`${done} of ${total} rated`);
      },
    });
    console.log(`${rated} jokes rated by ${humor.id}${failed ? `, ${failed} failed` : ""}.`);
    if (stopped) throw new Error(`Stopped early: ${stopped}`);
    const ranking = await rankBest(store.db, ranker, {
      maxRounds: number("rounds", { min: 1 }),
      // A local model answers one at a time anyway.
      concurrency: (config.ranker ?? config.humor)!.provider === "ollama" ? 1 : 4,
      onRound: (round, rounds, contenders) => console.log(`Round ${round} of ${rounds} done, ${contenders} jokes competing`),
    });
    if (ranking.stopped) throw new Error(`Ranking stopped early, so the best list is unchanged: ${ranking.stopped}`);
    console.log(`Best list: ${ranking.best} jokes, from ${ranking.compared} new comparisons${ranking.failed ? ` (${ranking.failed} failed)` : ""}.`);
    const show = (title: string, sql: string) => {
      console.log(`\n${title}`);
      for (const j of store.db.prepare(sql).all()) console.log(`  ${(j.s as number).toFixed(2)}  #${j.id}  ${JSON.stringify(j.text)}`);
    };
    show("Best", "SELECT j.id, j.humor_score AS s, j.text FROM best b JOIN jokes j ON j.id = b.joke_id ORDER BY b.rank LIMIT 12");
    show("Lowest scores", "SELECT id, humor_score AS s, text FROM jokes WHERE status = 'published' AND humor_score IS NOT NULL ORDER BY humor_score, id LIMIT 5");
  },

  jobs() {
    const jobs = openStore(readConfig()).jobs();
    console.table(jobs.map((j) => ({ id: j.id, status: j.status, reason: j.stop_reason, accepted: j.accepted, target: j.target, attempts: j.next_index, usd: j.cost_usd })));
  },

  async deduplicate() {
    const config = readConfig();
    const store = openStore(config);
    if (values.reindex) await reindex(store, config);
    const { index } = assemble(config, store);
    const rows = store.db.prepare("SELECT id, text FROM jokes WHERE status = 'published' ORDER BY id").all() as { id: number; text: string }[];
    const vector = store.db.prepare("SELECT full, punchline FROM vectors WHERE joke_id = ?");
    const isPublished = store.db.prepare("SELECT 1 FROM jokes WHERE id = ? AND status = 'published'");
    let found = 0;
    for (const { id, text } of rows) {
      const v = vector.get(id) as { full: Uint8Array; punchline: Uint8Array } | undefined;
      const semantic = v ? index.semantic({ full: asInts(v.full), punchline: asInts(v.punchline) }, undefined, id) : null;
      const match = index.near(text, id) ?? (semantic?.kind === "duplicate" ? semantic : null);
      // Report each pair once, from its newer joke, and only while the older one is still showing.
      if (!match || match.jokeId > id || !isPublished.get(match.jokeId)) continue;
      found++;
      console.log(`#${id} resembles #${match.jokeId} (${match.similarity.toFixed(2)})\n  ${JSON.stringify(text)}\n  ${JSON.stringify(match.text)}`);
      if (values.hide) store.db.prepare("UPDATE jokes SET status = 'hidden' WHERE id = ?").run(id);
    }
    console.log(`${found} duplicates among ${rows.length} published jokes${values.hide ? ", now hidden" : ""}.`);
  },

  review() {
    const { db } = openStore(readConfig());
    const decide = (id: number, review: "kept" | "removed", status: string) =>
      transaction(db, () => {
        if (db.prepare("UPDATE jokes SET status = ? WHERE id = ?").run(status, id).changes === 0) throw new Error(`There is no joke #${id}.`);
        db.prepare("UPDATE reports SET review_status = ? WHERE joke_id = ? AND review_status = 'open'").run(review, id);
        console.log(`#${id} ${review}.`);
      });
    const keep = number("keep", { min: 1 });
    const remove = number("remove", { min: 1 });
    if (keep !== undefined) return decide(keep, "kept", "published");
    if (remove !== undefined) return decide(remove, "removed", "removed");
    const reported = db
      .prepare(
        `SELECT j.id, j.status, COUNT(*) AS reports, group_concat(DISTINCT r.reason) AS reasons, j.text FROM reports r JOIN jokes j ON j.id = r.joke_id
         WHERE r.review_status = 'open' GROUP BY j.id ORDER BY reports DESC LIMIT 50`,
      )
      .all();
    if (reported.length === 0) console.log("No open reports.");
    for (const r of reported) console.log(`#${r.id} (${r.status}) ${r.reports} reports: ${r.reasons}\n  ${JSON.stringify(r.text)}`);
    for (const c of db.prepare("SELECT status, COUNT(*) AS count FROM candidates GROUP BY status").all()) console.log(`${c.count} candidates ${c.status}`);
  },

  async site() {
    const { published, demo } = await exportSite(openStore(readConfig()).db, fromRoot("apps/web/public/data"));
    console.log(`Wrote ${published} jokes to apps/web/public/data.${demo ? " These are template test jokes, and the site will say so." : ""}`);
  },
};

async function reindex(store: WorkerStore, config: GeneratorConfig): Promise<void> {
  const embedder = createEmbedder(config);
  const jokes = store.db.prepare("SELECT id, text FROM jokes ORDER BY id").all() as { id: number; text: string }[];
  // Embed everything before touching the old index, so a failure half way leaves it intact.
  const vectors = new Map<number, ReturnType<typeof toVectors>>();
  for (let i = 0; i < jokes.length; i += 32) {
    const chunk = jokes.slice(i, i + 32);
    const embedded = await embedder.embed(chunk.flatMap((j) => textsToEmbed(j.text)));
    chunk.forEach((j, k) => vectors.set(j.id, toVectors(embedded.slice(k * 2, k * 2 + 2))));
  }
  store.db.prepare("DELETE FROM meta WHERE key = 'embedder'").run();
  const { index } = assemble(config, store);
  transaction(store.db, () => {
    store.db.exec("DELETE FROM vectors; DELETE FROM vector_buckets;");
    for (const [id, v] of vectors) index.addVectors(id, v);
  });
  console.log(`Reindexed ${jokes.length} jokes with ${embedder.id}.`);
}

const command = commands[positionals[0] ?? ""];
if (!command || values.help) {
  console.log(HELP);
  process.exitCode = values.help ? 0 : 1;
} else {
  try {
    await command();
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
