import type { DatabaseSync } from "node:sqlite";
import { transaction } from "@omj/database/node";
import type { JokeEvaluator } from "@omj/evaluation";
import { BudgetExceeded } from "@omj/generation";

const MAX_FAILURES_IN_A_ROW = 5;

/** Rates published jokes this evaluator has not seen yet. Safe to stop and run again. */
export async function rateJokes(
  db: DatabaseSync,
  evaluator: JokeEvaluator,
  { limit = Infinity, onRated }: { limit?: number; onRated?: (done: number, total: number) => void } = {},
): Promise<{ rated: number; failed: number; stopped: string | null }> {
  const jokes = (
    db
      .prepare("SELECT id, text FROM jokes j WHERE status = 'published' AND NOT EXISTS (SELECT 1 FROM evaluations e WHERE e.joke_id = j.id AND e.evaluator_id = ?) ORDER BY id")
      .all(evaluator.id) as { id: number; text: string }[]
  ).slice(0, limit);
  const save = db.prepare("INSERT INTO evaluations (joke_id, evaluator_id, version, result, cost_usd, evaluated_at) VALUES (?, ?, '1', ?, ?, ?)");
  const score = db.prepare("UPDATE jokes SET humor_score = ? WHERE id = ?");
  let rated = 0;
  let failed = 0;
  let inARow = 0;
  for (const { id, text } of jokes) {
    try {
      const result = await evaluator.evaluate(text);
      transaction(db, () => {
        save.run(id, evaluator.id, JSON.stringify(result), result.evaluationCost ?? 0, result.evaluatedAt);
        score.run(result.humorScore ?? null, id);
      });
      inARow = 0;
      rated++;
      onRated?.(rated, jokes.length);
    } catch (error) {
      failed++;
      if (error instanceof BudgetExceeded || ++inARow >= MAX_FAILURES_IN_A_ROW) return { rated, failed, stopped: (error as Error).message };
    }
  }
  return { rated, failed, stopped: null };
}
