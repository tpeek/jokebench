import type { DatabaseSync } from "node:sqlite";
import { transaction } from "@omj/database/node";
import type { PairJudge } from "@omj/evaluation";
import { BudgetExceeded } from "@omj/generation";
import { hash32 } from "@omj/shared";

const MAX_BEST = 500;
/** Jokes that compete for each place on the list. Scores are too coarse to pick the list alone. */
const CONTENDERS_PER_PLACE = 3;
const MAX_FAILURES_IN_A_ROW = 5;
/**
 * A judge that names the same winner in both orders less often than this goes by position, and is
 * stopped early. Not higher: good jokes meet in later rounds, where honest draws are common.
 */
const MIN_CONSISTENCY = 0.4;
/** How often the other verdicts must predict a held-out one. Guessing manages half. */
const MIN_PREDICTED = 0.65;
/** Differences in log probability smaller than this count as a draw. */
const MIN_LEAN = 0.1;
const MATCHES_BEFORE_CHECK = 20;

/** The top tenth, so "best" keeps meaning something as the collection grows. */
export const bestSize = (rated: number) => Math.min(MAX_BEST, Math.ceil(rated / 10));

interface Match {
  first: number;
  second: number;
  /** Null when the two orders gave different winners. */
  winner: number | null;
}

/** Bradley-Terry strengths: beating a strong joke counts for more than beating a weak one. */
export function strengths(ids: number[], matches: Match[]): Map<number, number> {
  const strength = new Map(ids.map((id) => [id, 1]));
  for (let round = 0; round < 100; round++) {
    // Everyone also gets half a win and half a loss against an average joke, so that nobody's
    // strength runs off to zero or infinity after a perfect record.
    const wins = new Map(ids.map((id) => [id, 0.5]));
    const load = new Map(ids.map((id) => [id, 1 / (strength.get(id)! + 1)]));
    for (const { first, second, winner } of matches) {
      for (const id of [first, second]) wins.set(id, wins.get(id)! + (winner === null ? 0.5 : winner === id ? 1 : 0));
      const share = 1 / (strength.get(first)! + strength.get(second)!);
      load.set(first, load.get(first)! + share);
      load.set(second, load.get(second)! + share);
    }
    for (const id of ids) strength.set(id, wins.get(id)! / load.get(id)!);
  }
  return strength;
}

/** Predicts each clear verdict from the others, to see whether a judge's verdicts fit together. */
export function predictability(ids: number[], matches: Match[]): { right: number; total: number } {
  // Leaves out one at a time while there are few, and a fiftieth at a time once there are many.
  const folds = Math.min(matches.length, 50);
  let right = 0;
  let total = 0;
  for (let fold = 0; fold < folds; fold++) {
    const strength = strengths(ids, matches.filter((_, i) => i % folds !== fold));
    for (const { first, second, winner } of matches.filter((_, i) => i % folds === fold)) {
      const lead = strength.get(first)! - strength.get(second)!;
      if (winner === null || Math.abs(lead) < 1e-9) continue;
      total++;
      right += Number(lead > 0 === (winner === first));
    }
  }
  return { right, total };
}

async function winnerOf(judge: PairJudge, a: { id: number; text: string }, b: { id: number; text: string }): Promise<number | null> {
  if (judge.lean) {
    // Whatever the judge gives a position, it gives it both times, so subtracting removes it.
    const difference = (await judge.lean(a.text, b.text)) - (await judge.lean(b.text, a.text));
    return Math.abs(difference) < MIN_LEAN ? null : difference > 0 ? a.id : b.id;
  }
  const there = (await judge.compare(a.text, b.text)) === 1 ? a.id : b.id;
  const back = (await judge.compare(b.text, a.text)) === 1 ? b.id : a.id;
  return there === back ? there : null;
}

/**
 * Picks the best list. The highest scorers meet in rounds, each against a joke doing about as well.
 * Verdicts are stored, so stopping loses nothing and later runs only ask about new contenders.
 */
export async function rankBest(
  db: DatabaseSync,
  judge: PairJudge,
  { onRound, concurrency = 1, maxRounds = Infinity }: { maxRounds?: number; onRound?: (round: number, rounds: number, contenders: number) => void; concurrency?: number } = {},
): Promise<{ best: number; contenders: number; compared: number; failed: number; stopped: string | null }> {
  const rated = db.prepare("SELECT id, text, humor_score AS score FROM jokes WHERE status = 'published' AND humor_score IS NOT NULL").all() as { id: number; text: string; score: number }[];
  const places = bestSize(rated.length);
  // Many jokes tie on score. A hash breaks ties, because breaking them by id would favour old jokes.
  const pool = rated.sort((a, b) => b.score - a.score || hash32(`tie:${a.id}`) - hash32(`tie:${b.id}`) || a.id - b.id).slice(0, places * CONTENDERS_PER_PLACE);
  const texts = new Map(pool.map((j) => [j.id, j.text]));
  const ids = [...texts.keys()];
  const rounds = ids.length < 2 ? 0 : Math.min(maxRounds, ids.length - 1, Math.ceil(Math.log2(ids.length)) + 2);

  const matches = (db.prepare("SELECT first_id AS first, second_id AS second, winner_id AS winner FROM comparisons WHERE judge_id = ?").all(judge.id) as unknown as Match[]).filter((m) => texts.has(m.first) && texts.has(m.second));
  const key = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const met = new Set(matches.map((m) => key(m.first, m.second)));
  const games = new Map(ids.map((id) => [id, 0]));
  const count = (m: Match) => {
    games.set(m.first, games.get(m.first)! + 1);
    games.set(m.second, games.get(m.second)! + 1);
  };
  matches.forEach(count);
  const save = db.prepare("INSERT INTO comparisons VALUES (?, ?, ?, ?, ?)");
  let compared = 0;
  let failed = 0;
  let inARow = 0;
  const result = (best: number, stopped: string | null) => ({ best, contenders: ids.length, compared, failed, stopped });

  // Someone can be left without an opponent, so passes continue until nobody is short of a game.
  let progress = true;
  for (let pass = 1; pass <= rounds || progress; pass++) {
    const round = Math.min(pass, rounds);
    progress = false;
    const strength = strengths(ids, matches);
    const standing = [...ids].sort((a, b) => strength.get(b)! - strength.get(a)! || ids.indexOf(a) - ids.indexOf(b));
    const busy = new Set<number>();
    const pairs: [number, number][] = [];
    for (const [place, a] of standing.entries()) {
      if (busy.has(a) || games.get(a)! >= round) continue;
      const free = standing.filter((b) => b !== a && !busy.has(b) && !met.has(key(a, b)));
      // Prefer someone who also needs a game, then whoever stands closest.
      const b = free.sort((x, y) => Number(games.get(x)! >= round) - Number(games.get(y)! >= round) || Math.abs(standing.indexOf(x) - place) - Math.abs(standing.indexOf(y) - place))[0];
      if (b === undefined) continue;
      progress = true;
      busy.add(a).add(b);
      met.add(key(a, b));
      pairs.push([a, b]);
    }
    let stopped: string | null = null;
    const play = async () => {
      for (let pair = pairs.shift(); pair && stopped === null; pair = pairs.shift()) {
        const [a, b] = pair;
        try {
          // Both orders, because a model may favour a position far more than it favours a joke.
          const match: Match = { first: a, second: b, winner: await winnerOf(judge, { id: a, text: texts.get(a)! }, { id: b, text: texts.get(b)! }) };
          save.run(judge.id, a, b, match.winner, new Date().toISOString());
          matches.push(match);
          count(match);
          compared++;
          inARow = 0;
        } catch (error) {
          failed++;
          if (error instanceof BudgetExceeded || ++inARow >= MAX_FAILURES_IN_A_ROW) stopped = (error as Error).message;
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, play));
    // The old list stays until a full ranking is done.
    if (stopped !== null) return result(0, stopped);
    if (pass <= rounds) onRound?.(round, rounds, ids.length);
    const consistent = matches.filter((m) => m.winner !== null).length;
    if (matches.length >= MATCHES_BEFORE_CHECK && consistent / matches.length < MIN_CONSISTENCY) {
      return result(0, `${judge.id} cannot judge these jokes: it named the same winner in both orders only ${consistent} of ${matches.length} times. Use a stronger model.`);
    }
  }
  if (matches.length >= MATCHES_BEFORE_CHECK) {
    const { right, total } = predictability(ids, matches);
    if (total === 0 || right / total < MIN_PREDICTED) {
      return result(0, `${judge.id} cannot judge these jokes: its verdicts do not fit together (${right} of ${total} could be predicted from the others). Use a stronger model.`);
    }
  }

  const strength = strengths(ids, matches);
  const best = [...ids].sort((a, b) => strength.get(b)! - strength.get(a)! || ids.indexOf(a) - ids.indexOf(b)).slice(0, places);
  transaction(db, () => {
    db.exec("DELETE FROM best");
    const add = db.prepare("INSERT INTO best VALUES (?, ?)");
    best.forEach((id, i) => add.run(i + 1, id));
  });
  return result(best.length, null);
}
