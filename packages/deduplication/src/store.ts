import type { DatabaseSync } from "node:sqlite";
import { cosine, quantize, vectorBuckets } from "./embedding.ts";
import { bandKeys, jaccard, shingles } from "./minhash.ts";
import { normalizeForComparison, punchlineKey, punchlineOf, textHash } from "./normalize.ts";

export interface DuplicateThresholds {
  /** Character overlap (0-1) at which two jokes are the same joke reworded slightly. */
  near: number;
  /** Lower overlap that is enough when the punchlines are identical. */
  nearWithSamePunchline: number;
  /** Whole-joke cosine at which two jokes are the same idea. */
  semantic: number;
  /** From here up to `semantic`, a matching punchline or the AI judge decides. */
  semanticAmbiguous: number;
  semanticPunchline: number;
}

export interface JokeVectors {
  full: Int8Array;
  punchline: Int8Array;
}
export interface Match {
  jokeId: number;
  text: string;
  similarity: number;
}
export type SemanticResult = { kind: "distinct" } | ({ kind: "duplicate" | "ambiguous" } & Match);

/** Texts to embed for one joke, in the order `toVectors` expects. */
export const textsToEmbed = (joke: string): [string, string] => [joke, punchlineOf(joke)];
export const toVectors = ([full, punchline]: Float32Array[]): JokeVectors => ({ full: quantize(full!), punchline: quantize(punchline!) });

const asBytes = (v: Int8Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
export const asInts = (b: Uint8Array) => new Int8Array(b.buffer, b.byteOffset, b.byteLength);
const marks = (n: number) => Array(n).fill("?").join(",");

/** Finds jokes that resemble a candidate without comparing it to every joke. */
export class DuplicateIndex {
  constructor(
    private readonly db: DatabaseSync,
    private readonly thresholds: DuplicateThresholds,
  ) {}

  /** Ties the stored vectors to one embedding model. */
  claimEmbedder(id: string): void {
    this.db.prepare("INSERT OR IGNORE INTO meta VALUES ('embedder', ?)").run(id);
    const current = this.db.prepare("SELECT value FROM meta WHERE key = 'embedder'").get()!.value;
    if (current !== id) {
      throw new Error(`This database holds embeddings from "${current}", not "${id}". Run "npm run deduplicate -- --reindex" with the new configuration first.`);
    }
  }

  exact(text: string): number | null {
    return (this.db.prepare("SELECT id FROM jokes WHERE text_hash = ?").get(textHash(text))?.id as number | undefined) ?? null;
  }

  near(text: string, ignoreId = 0): Match | null {
    const mine = shingles(normalizeForComparison(text));
    const keys = bandKeys(mine);
    const punchline = punchlineKey(text);
    const rows = this.db
      .prepare(
        `SELECT j.id, j.text, c.same FROM (
           SELECT joke_id, MAX(same) AS same FROM (
             SELECT * FROM (SELECT joke_id, 0 AS same FROM near_bands WHERE band IN (${marks(keys.length)}) GROUP BY joke_id ORDER BY COUNT(*) DESC LIMIT 64)
             UNION ALL
             SELECT * FROM (SELECT joke_id, 1 AS same FROM punchlines WHERE hash = ? LIMIT 64)
           ) GROUP BY joke_id) c JOIN jokes j ON j.id = c.joke_id WHERE j.id <> ?`,
      )
      .all(...keys, punchline ?? -1, ignoreId) as { id: number; text: string; same: number }[];
    let best: Match | null = null;
    for (const row of rows) {
      const similarity = jaccard(mine, shingles(normalizeForComparison(row.text)));
      if (similarity < (row.same ? this.thresholds.nearWithSamePunchline : this.thresholds.near)) continue;
      if (!best || similarity > best.similarity) best = { jokeId: row.id, text: row.text, similarity };
    }
    return best;
  }

  /** `cleared` lists jokes a judge has already found to be different. */
  semantic(vectors: JokeVectors, cleared: ReadonlySet<number> = new Set(), ignoreId = 0): SemanticResult {
    const t = this.thresholds;
    const { probes } = vectorBuckets(vectors.full);
    const rows = this.db
      .prepare(
        `SELECT v.joke_id AS id, v.full, v.punchline FROM (
           SELECT joke_id FROM vector_buckets WHERE bucket IN (${marks(probes.length)}) GROUP BY joke_id ORDER BY COUNT(*) DESC LIMIT 200
         ) c JOIN vectors v ON v.joke_id = c.joke_id WHERE v.joke_id <> ?`,
      )
      .all(...probes, ignoreId) as { id: number; full: Uint8Array; punchline: Uint8Array }[];
    let best: { id: number; similarity: number; duplicate: boolean } | null = null;
    for (const row of rows) {
      const similarity = cosine(vectors.full, asInts(row.full));
      if (similarity < t.semanticAmbiguous) continue;
      const duplicate = similarity >= t.semantic || cosine(vectors.punchline, asInts(row.punchline)) >= t.semanticPunchline;
      if (!duplicate && cleared.has(row.id)) continue;
      if (!best || Number(duplicate) > Number(best.duplicate) || (duplicate === best.duplicate && similarity > best.similarity)) best = { id: row.id, similarity, duplicate };
    }
    if (!best) return { kind: "distinct" };
    const text = this.db.prepare("SELECT text FROM jokes WHERE id = ?").get(best.id)!.text as string;
    return { kind: best.duplicate ? "duplicate" : "ambiguous", jokeId: best.id, similarity: best.similarity, text };
  }

  /** Call in the same transaction that inserts the joke. */
  add(jokeId: number, text: string, vectors: JokeVectors): void {
    const band = this.db.prepare("INSERT OR IGNORE INTO near_bands VALUES (?, ?)");
    for (const key of bandKeys(shingles(normalizeForComparison(text)))) band.run(key, jokeId);
    const punchline = punchlineKey(text);
    if (punchline !== null) this.db.prepare("INSERT OR IGNORE INTO punchlines VALUES (?, ?)").run(punchline, jokeId);
    this.addVectors(jokeId, vectors);
  }

  addVectors(jokeId: number, vectors: JokeVectors): void {
    this.db.prepare("INSERT INTO vectors VALUES (?, ?, ?)").run(jokeId, asBytes(vectors.full), asBytes(vectors.punchline));
    const bucket = this.db.prepare("INSERT OR IGNORE INTO vector_buckets VALUES (?, ?)");
    for (const key of vectorBuckets(vectors.full).home) bucket.run(key, jokeId);
  }
}
