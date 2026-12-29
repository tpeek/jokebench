// Builds a synthetic collection and times the operations that grow with it.
// Usage: npm run perf -- --size 100000   (the default; 1000000 takes several minutes)
import { rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { headline, randomJoke, setVote, siteStats, topJokes } from "@omj/database";
import { asSqlDatabase, openDatabase, transaction } from "@omj/database/node";
import { DuplicateIndex, LexicalEmbedder, textHash, textsToEmbed, toVectors } from "@omj/deduplication";
import { Rng } from "@omj/shared";
import { ConceptLibrary } from "@omj/prompts";
import { MockJokeGenerator } from "@omj/generation";
import { buildPrompt } from "@omj/prompts";

const { values } = parseArgs({ options: { size: { type: "string", default: "100000" } } });
const size = Number(values.size);
const path = join(tmpdir(), `omj-perf-${size}.sqlite`);
for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
const db = openDatabase(path);
const index = new DuplicateIndex(db, { near: 0.6, nearWithSamePunchline: 0.25, semantic: 0.92, semanticAmbiguous: 0.85, semanticPunchline: 0.92 });
const embedder = new LexicalEmbedder();
const mock = new MockJokeGenerator(ConceptLibrary.load(), "mock", 0);
const library = ConceptLibrary.load();

async function joke(i: number): Promise<string> {
  const spec = buildPrompt({ strategy: "single_concept", seed: i, batchSize: 1, library });
  return `${(await mock.generate({ spec, temperature: 1, maxTokens: 1 })).candidates[0]} (No. ${i})`;
}
const time = async <T>(label: string, runs: number, work: (i: number) => Promise<T> | T) => {
  const start = performance.now();
  for (let i = 0; i < runs; i++) await work(i);
  const each = (performance.now() - start) / runs;
  console.log(`${label.padEnd(44)} ${each < 1 ? `${(each * 1000).toFixed(0)} µs` : `${each.toFixed(1)} ms`}`);
};

console.log(`Building ${size.toLocaleString()} jokes with full duplicate indexes...`);
const started = performance.now();
const insert = db.prepare("INSERT INTO jokes (text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at) VALUES (?, ?, 'animals', 'mock', 'single_concept', '{}', 'safe', 't', 't') RETURNING id");
for (let from = 0; from < size; from += 5000) {
  const texts = await Promise.all(Array.from({ length: Math.min(5000, size - from) }, (_, k) => joke(from + k)));
  const vectors = await Promise.all(texts.map(async (t) => toVectors(await embedder.embed(textsToEmbed(t)))));
  transaction(db, () => texts.forEach((t, k) => index.add(insert.get(t, textHash(t))!.id as number, t, vectors[k]!)));
}
const buildSeconds = (performance.now() - started) / 1000;
db.exec("PRAGMA wal_checkpoint(TRUNCATE); ANALYZE;");
console.log(`Built in ${buildSeconds.toFixed(0)}s (${Math.round(size / buildSeconds).toLocaleString()} jokes a second). Database: ${(statSync(path).size / 1e6).toFixed(0)} MB, ${(statSync(path).size / size).toFixed(0)} bytes a joke.\n`);

const sql = asSqlDatabase(db);
const rng = new Rng(1);
await time("Random joke (API)", 2000, () => randomJoke(sql, [], () => rng.next()));
await time("Headline count", 2000, () => headline(sql));
for (let i = 0; i < 3000; i++) await setVote(sql, 1 + rng.int(size), `visitor-${i % 300}`, rng.next() < 0.7 ? 1 : -1);
await time("Vote", 1000, (i) => setVote(sql, 1 + rng.int(size), `v${i}`, 1));
await time("Top 10", 200, () => topJokes(sql));
await time("Statistics page", 20, () => siteStats(sql));
const fresh = await Promise.all(Array.from({ length: 300 }, (_, i) => joke(size + i)));
await time("Exact duplicate check", 300, (i) => index.exact(fresh[i]!));
await time("Near-duplicate check", 300, (i) => index.near(fresh[i]!));
const vectors = await Promise.all(fresh.map(async (t) => toVectors(await embedder.embed(textsToEmbed(t)))));
await time("Semantic duplicate check", 300, (i) => index.semantic(vectors[i]!));
db.close();
for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
