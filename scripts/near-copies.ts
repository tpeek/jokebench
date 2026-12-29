// How many jokes in a database are near-copies of another? Compares a random sample against every joke.
// Usage: npx tsx scripts/near-copies.ts [database] [sample size]
import { DatabaseSync } from "node:sqlite";
import { normalizeForComparison, punchlineKey, shingles } from "@omj/deduplication";

const NEAR = Number(process.env.NEAR ?? 0.6);
const NEAR_SAME_PUNCHLINE = Number(process.env.NEAR_SAME ?? 0.25);
const db = new DatabaseSync(process.argv[2] ?? "data/local/bulk.sqlite");
const size = Number(process.argv[3] ?? 1500);
type Row = { id: number; text: string; model: string };

const total = (db.prepare("SELECT COUNT(*) AS n FROM jokes").get() as { n: number }).n;
let seed = 20261219;
const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const ids = new Set<number>();
while (ids.size < Math.min(size, total)) ids.add(1 + Math.floor(random() * total));
const get = db.prepare("SELECT id, text, model FROM jokes WHERE id = ?");
const sample = [...ids].map((id) => get.get(id) as Row | undefined).filter((row) => row !== undefined).map((row) => ({
  ...row, set: shingles(normalizeForComparison(row.text)), punchline: punchlineKey(row.text),
  copies: 0, earlier: false, best: 0, bestText: "",
}));
const postings = new Map<number, number[]>();
sample.forEach((s, i) => { for (const h of s.set) (postings.get(h) ?? postings.set(h, []).get(h)!).push(i); });

const punchlines = new Map<number, number>();
const shared = new Uint16Array(sample.length);
for (const row of db.prepare("SELECT id, text, model FROM jokes").iterate() as Iterable<Row>) {
  const punchline = punchlineKey(row.text);
  if (punchline !== null) punchlines.set(punchline, (punchlines.get(punchline) ?? 0) + 1);
  const set = shingles(normalizeForComparison(row.text));
  shared.fill(0);
  for (const h of set) { const list = postings.get(h); if (list) for (const i of list) shared[i]!++; }
  for (let i = 0; i < sample.length; i++) {
    if (shared[i]! < 5) continue;
    const s = sample[i]!;
    if (s.id === row.id) continue;
    const similarity = shared[i]! / (s.set.size + set.size - shared[i]!);
    if (similarity < (punchline !== null && punchline === s.punchline ? NEAR_SAME_PUNCHLINE : NEAR)) continue;
    s.copies++;
    if (row.id < s.id) s.earlier = true;
    if (similarity > s.best) { s.best = similarity; s.bestText = row.text; }
  }
}
const percent = (list: typeof sample, test: (s: (typeof sample)[number]) => boolean) => {
  const p = list.filter(test).length / list.length;
  return `${(100 * p).toFixed(1)}% ± ${(196 * Math.sqrt((p * (1 - p)) / list.length)).toFixed(1)}`;
};
console.log(`${total} jokes, sample of ${sample.length}. Near: ${NEAR}, or ${NEAR_SAME_PUNCHLINE} with the same punchline.`);
for (const model of ["all", ...new Set(sample.map((s) => s.model))]) {
  const list = model === "all" ? sample : sample.filter((s) => s.model === model);
  console.log(`${model} (${list.length}): has a near-copy ${percent(list, (s) => s.copies > 0)}; copies an earlier joke ${percent(list, (s) => s.earlier)}; 10+ copies ${percent(list, (s) => s.copies >= 10)}`);
}
const repeated = [...punchlines.values()].filter((n) => n > 1);
console.log(`Punchlines of 4+ words: ${punchlines.size} different; ${repeated.reduce((a, b) => a + b - 1, 0)} jokes reuse one word for word.`);
for (const s of sample.filter((s) => s.copies > 0).slice(0, 6)) console.log(JSON.stringify({ copies: s.copies, similarity: +s.best.toFixed(2), a: s.text, b: s.bestText }));
console.log("Most copied:");
for (const s of [...sample].sort((a, b) => b.copies - a.copies).slice(0, 4)) console.log(JSON.stringify({ copies: s.copies, text: s.text }));
