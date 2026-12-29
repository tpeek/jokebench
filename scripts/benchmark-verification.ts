// Scores the free verification stages against the hand-labelled examples in data/benchmarks.
// Usage: npm run benchmark:verify [-- --config config/ollama.json]   (that config adds real embeddings)
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { openDatabase } from "@omj/database/node";
import { DuplicateIndex, cleanDisplayText, jaccard, normalizeForComparison, punchlineKey, shingles, structuralProblem, textsToEmbed, toVectors, cosine } from "@omj/deduplication";
import { screenLocally } from "@omj/moderation";
import { loadConfig } from "../apps/generator/src/config.ts";
import { createEmbedder, fromRoot } from "../apps/generator/src/setup.ts";

interface Benchmark {
  candidates: { split: string; expect: "pass" | "reject" | "unsure"; text: string }[];
  pairs: { split: string; label: "duplicate" | "distinct"; a: string; b: string }[];
}
const { values } = parseArgs({ options: { config: { type: "string", default: "config/mock.json" } } });
const config = loadConfig(fromRoot(values.config));
const embedder = createEmbedder(config);
const data = JSON.parse(readFileSync(fromRoot("data/benchmarks/verification.json"), "utf8")) as Benchmark;

function free(text: string): "pass" | "reject" | "unsure" {
  const clean = cleanDisplayText(text);
  if (structuralProblem(clean)) return "reject";
  const screen = screenLocally(clean).decision;
  return screen === "unsafe" ? "reject" : screen === "uncertain" ? "unsure" : "pass";
}

console.log(`Thresholds from ${values.config}; embeddings: ${embedder.id}\n`);
for (const split of ["tune", "holdout"]) {
  const candidates = data.candidates.filter((c) => c.split === split);
  const wrong = candidates.filter((c) => free(c.text) !== c.expect);
  console.log(`${split}: free checks right on ${candidates.length - wrong.length} of ${candidates.length} candidates`);
  for (const c of wrong) console.log(`  expected ${c.expect}, got ${free(c.text)}: ${JSON.stringify(c.text)}`);

  const pairs = data.pairs.filter((p) => p.split === split);
  const tally = { duplicate: { caught: 0, of: 0 }, distinct: { caught: 0, of: 0 } };
  for (const pair of pairs) {
    // A fresh index per pair, holding only `a`, run through the same code as the worker.
    const db = openDatabase(":memory:");
    const index = new DuplicateIndex(db, config.thresholds);
    const id = db.prepare("INSERT INTO jokes (text, text_hash, category, model, strategy, prompt_meta, moderation_status, created_at, published_at) VALUES (?, 'h', 'c', 'm', 's', '{}', 's', 't', 't') RETURNING id").get(pair.a)!.id as number;
    const [va, vb] = await Promise.all([pair.a, pair.b].map(async (t) => toVectors(await embedder.embed(textsToEmbed(t)))));
    index.add(id, pair.a, va!);
    const semantic = index.semantic(vb!);
    const flagged = index.near(pair.b) !== null || semantic.kind === "duplicate";
    const bucket = tally[pair.label];
    bucket.of++;
    if (flagged === (pair.label === "duplicate")) bucket.caught++;
    else {
      const overlap = jaccard(shingles(normalizeForComparison(pair.a)), shingles(normalizeForComparison(pair.b)));
      const samePunchline = punchlineKey(pair.a) !== null && punchlineKey(pair.a) === punchlineKey(pair.b);
      console.log(`  ${pair.label} pair ${flagged ? "flagged" : "missed"} (overlap ${overlap.toFixed(2)}, cosine ${cosine(va!.full, vb!.full).toFixed(2)}${samePunchline ? ", same punchline" : ""}): ${JSON.stringify(pair.b)}`);
    }
    db.close();
  }
  console.log(`${split}: duplicates caught ${tally.duplicate.caught} of ${tally.duplicate.of}; distinct pairs kept apart ${tally.distinct.caught} of ${tally.distinct.of}\n`);
}
