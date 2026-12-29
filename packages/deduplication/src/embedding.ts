import { z } from "zod";
import { postJson, badResponse } from "@omj/generation";
import { hash32, mix32 } from "@omj/shared";
import { normalizeForComparison } from "./normalize.ts";

export interface Embedder {
  /** Vectors from different ids are not comparable, so the store refuses to mix them. */
  id: string;
  /** Returns one unit-length vector per text. */
  embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
}

/**
 * Compares wording, not meaning: it hashes words and word pairs into a vector. It needs no model,
 * which makes it right for tests and mock runs, but it cannot recognise a paraphrase.
 */
export class LexicalEmbedder implements Embedder {
  readonly id = "lexical-hash-v1";
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const vector = new Float32Array(256);
      const words = normalizeForComparison(text).split(" ");
      const add = (feature: string, weight: number) => {
        const h = hash32(feature);
        vector[h & 255]! += h & 256 ? weight : -weight;
      };
      words.forEach((word, i) => {
        add(word, word.length > 3 ? 1 : 0.3);
        if (i > 0) add(`${words[i - 1]} ${word}`, 0.7);
      });
      return unit(vector);
    });
  }
}

const embedResponse = z.object({ embeddings: z.array(z.array(z.number())) });

/** Embeddings from a local Ollama model, per https://docs.ollama.com/api/embed */
export class OllamaEmbedder implements Embedder {
  readonly id: string;
  constructor(private readonly options: { model: string; baseUrl?: string; dimensions?: number; prefix?: string; fetch?: typeof fetch }) {
    this.id = `ollama/${options.model}${options.dimensions ? `@${options.dimensions}` : ""}`;
  }
  async embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    const { model, baseUrl = "http://localhost:11434", dimensions, prefix = "" } = this.options;
    const raw = await postJson(this.id, {
      url: `${baseUrl}/api/embed`, signal, timeoutMs: 60_000, fetch: this.options.fetch,
      body: { model, input: texts.map((t) => prefix + t), ...(dimensions ? { dimensions } : {}) },
    });
    const parsed = embedResponse.safeParse(raw);
    if (!parsed.success || parsed.data.embeddings.length !== texts.length) throw badResponse(this.id, "embeddings missing");
    return parsed.data.embeddings.map((e) => unit(Float32Array.from(e)));
  }
}

export function unit(vector: Float32Array): Float32Array {
  const length = Math.hypot(...vector);
  return length === 0 ? vector : vector.map((x) => x / length);
}

/** One byte per dimension: a quarter of the space, with an error well under 0.01 in cosine. */
export function quantize(vector: Float32Array): Int8Array {
  let max = 1e-9;
  for (const x of vector) max = Math.max(max, Math.abs(x));
  return Int8Array.from(vector, (x) => Math.round((x / max) * 127));
}

export function cosine(a: Int8Array, b: Int8Array): number {
  if (a.length !== b.length) throw new Error("Vectors have different dimensions");
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    dot += x * y;
    aa += x * x;
    bb += y * y;
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

const TABLES = 12;
const BITS = 16;
const planes = new Map<number, Int8Array>();

function hyperplanes(dimensions: number): Int8Array {
  let p = planes.get(dimensions);
  if (!p) {
    p = Int8Array.from({ length: TABLES * BITS * dimensions }, (_, i) => (mix32(i + 1) & 1 ? 1 : -1));
    planes.set(dimensions, p);
  }
  return p;
}

/**
 * Random-hyperplane buckets for approximate nearest-neighbour search. A vector is stored under
 * `home` and looked up under `probes`, which adds every bucket one bit away. Two vectors at 0.9
 * cosine meet about 99% of the time, and at 0.85 about 93%.
 */
export function vectorBuckets(v: Int8Array): { home: number[]; probes: number[] } {
  const p = hyperplanes(v.length);
  const home: number[] = [];
  const probes: number[] = [];
  for (let table = 0; table < TABLES; table++) {
    let code = 0;
    for (let bit = 0; bit < BITS; bit++) {
      const offset = (table * BITS + bit) * v.length;
      let sum = 0;
      for (let i = 0; i < v.length; i++) sum += v[i]! * p[offset + i]!;
      if (sum >= 0) code |= 1 << bit;
    }
    home.push(table * 65536 + code);
    probes.push(table * 65536 + code);
    for (let bit = 0; bit < BITS; bit++) probes.push(table * 65536 + (code ^ (1 << bit)));
  }
  return { home, probes };
}
