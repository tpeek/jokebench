import { hash32, mix32 } from "@omj/shared";

const BANDS = 16;
const ROWS = 4;
const SEEDS = Uint32Array.from({ length: BANDS * ROWS }, (_, i) => mix32((i + 1) * 0x9e3779b9));

/** Hashes of every five-character window. */
export function shingles(normalized: string, size = 5): Set<number> {
  const text = ` ${normalized} `;
  const set = new Set<number>();
  for (let i = 0; i + size <= text.length; i++) set.add(hash32(text.slice(i, i + size)));
  return set;
}

export function jaccard(a: Set<number>, b: Set<number>): number {
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const item of small) if (large.has(item)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 1 : shared / union;
}

/**
 * Locality-sensitive keys: texts that share at least one key are worth comparing properly.
 * With 16 bands of 4 rows, two texts at 0.7 similarity share a key about 99% of the time,
 * and two at 0.3 about 12% of the time.
 */
export function bandKeys(set: Set<number>): number[] {
  const minimums = new Uint32Array(SEEDS.length).fill(0xffffffff);
  for (const item of set) {
    for (let i = 0; i < SEEDS.length; i++) {
      const h = mix32(item ^ SEEDS[i]!);
      if (h < minimums[i]!) minimums[i] = h;
    }
  }
  return Array.from({ length: BANDS }, (_, band) => {
    let h = band;
    for (let row = 0; row < ROWS; row++) h = mix32(h ^ minimums[band * ROWS + row]!) + row;
    // Band number in the high bits keeps bands from matching each other. Stays below 2^53.
    return band * 2 ** 32 + (h >>> 0);
  });
}
