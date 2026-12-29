/**
 * Finds existing jokes that a new joke may repeat, by the words they share, with rare words counting for more. Shared words
 * only find candidates: a model then decides which are the same joke (scripts/same-joke.ts).
 */
const COMMON = new Set("a an the and or but if so because i you he she it we they my your his her its our their me him them us to of in on at for with from by as is are was were be been do does did have has had that this what why when how who not no just can could would will said says say asked told get got im dont".split(" "));

/** The words that tell jokes apart, with simple plurals made singular. */
export function tellingWords(text: string): Set<string> {
  const words = text.toLowerCase().replace(/['’]/g, "").match(/[a-z0-9]+/g) ?? [];
  return new Set(words.filter((w) => !COMMON.has(w)).map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)));
}

export interface Existing { key: string; text: string }
export interface Match { joke: number; key: string; text: string; score: number }

export class RepeatFinder {
  private readonly counts = new Map<string, number>();
  private total = 0;
  private readonly withWord = new Map<string, number[]>();
  private readonly sets: Set<string>[];
  private sizes: number[] | undefined;
  constructor(texts: string[]) {
    this.sets = texts.map(tellingWords);
    this.sets.forEach((set, i) => { for (const w of set) (this.withWord.get(w) ?? this.withWord.set(w, []).get(w)!).push(i); });
  }
  /** Shows it ordinary jokes, from which it learns how rare each word is. Do this before `search`. */
  learn(text: string): void {
    this.total++;
    for (const w of tellingWords(text)) this.counts.set(w, (this.counts.get(w) ?? 0) + 1);
  }
  private weight(word: string): number {
    return Math.log(Math.max(2, this.total) / (this.counts.get(word) ?? 1)) ** 2;
  }
  private size(words: Set<string>): number {
    let sum = 0;
    for (const w of words) sum += this.weight(w);
    return Math.sqrt(sum) || 1;
  }
  /** The closest existing jokes for each new one: `keep` at most, each scoring at least `least` (1 is the same words) and sharing 3 words. */
  search(existing: Iterable<Existing>, { keep, least, allowed }: { keep: number; least: number; allowed?: (joke: number, key: string) => boolean }): Match[] {
    this.sizes ??= this.sets.map((s) => this.size(s));
    const best: Match[][] = this.sets.map(() => []);
    for (const { key, text } of existing) {
      const words = tellingWords(text), shared = new Map<number, { n: number; sum: number }>();
      for (const w of words) {
        const jokes = this.withWord.get(w);
        if (!jokes) continue;
        const weight = this.weight(w);
        for (const j of jokes) {
          const s = shared.get(j);
          if (s) { s.n++; s.sum += weight; } else shared.set(j, { n: 1, sum: weight });
        }
      }
      let size = 0;
      for (const [joke, s] of shared) {
        if (s.n < 3) continue;
        size ||= this.size(words);
        const score = s.sum / (size * this.sizes[joke]!), list = best[joke]!;
        if (score < least || (list.length === keep && score <= list.at(-1)!.score) || (allowed && !allowed(joke, key))) continue;
        list.push({ joke, key, text, score });
        list.sort((a, b) => b.score - a.score);
        if (list.length > keep) list.pop();
      }
    }
    return best.flat();
  }
}

/**
 * Goes down a ranking, best first, and says which jokes to leave out: the known ones, and any that repeats a better joke, whether
 * that one was kept or left out itself. `known` gives the existing joke each one retells, `repeats` pairs a joke with better ones.
 */
export function leaveOut(ranked: string[], known: Map<string, string>, repeats: { joke: string; other: string }[]): Map<string, { known: boolean; other: string }> {
  const out = new Map<string, { known: boolean; other: string }>(), place = new Map(ranked.map((key, i) => [key, i]));
  for (const key of ranked) {
    const better = repeats.filter((r) => r.joke === key && (place.get(r.other) ?? Infinity) < place.get(key)!).map((r) => r.other);
    const retold = known.get(key) ?? better.map((b) => out.get(b)).find((o) => o?.known)?.other;
    if (retold !== undefined) out.set(key, { known: true, other: retold });
    else if (better.length) out.set(key, { known: false, other: better[0]! });
  }
  return out;
}

/** The second column of a two-column CSV whose rows are one line each, without its header. */
export function* secondColumn(csv: string): Generator<string> {
  for (const line of csv.split(/\r?\n/).slice(1)) {
    const field = /^[^,]*,(.*)$/.exec(line)?.[1];
    if (field) yield field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field;
  }
}
