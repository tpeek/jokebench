// JokeBench: scores models added after version 1 was frozen. Each plays 200 head-to-heads, two a subject, against the 50 frozen
// opponents (four each), judged like theirs. Its score is the share it wins, so nobody else's score is involved or changed.
// About 20 calls a model on the owner's ChatGPT plan, so no bill. Votes are kept; it carries on when run again.
// Adding a model, in order:
//   npx tsx --env-file=.env.local scripts/jokebench-write.ts --only NAME        (paid models: --paid-usd N, see its header)
//   npx tsx --env-file=.env.local scripts/jokebench-score.ts --usd N
//   python3 -I scripts/jokebench-similar.py
//   npx tsx --env-file=.env.local scripts/jokebench-original.ts --jev-usd N --claude-usd N      (both cap everything ever spent)
//   npx tsx --env-file=.env.local scripts/jokebench-score.ts --usd N            (again, now that repeats are known)
//   npx tsx scripts/jokebench-challenge.ts --judge
//   npx tsx --env-file=.env.local scripts/jokebench-page.ts, then npm run build
// Models that lost jokes to our own length limit were asked again with jokebench-redo.ts, then went through the same steps.
// Usage: npx tsx scripts/jokebench-challenge.ts [--judge] [--replay MODEL]    without --judge it only shows the results
// --replay plays a frozen opponent again as if it were new, to check that its score comes out about the same. It changes nothing.
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { hash32, Rng } from "@omj/shared";
import { askCodex, BENCH_DB, duelPrompt, frozen, opponents, outcome, readPicks, type FrozenModel } from "./jokebench-lib.ts";

const { values } = parseArgs({ options: { judge: { type: "boolean" }, replay: { type: "string" } } });
const v1 = frozen();
if (!v1) throw new Error("Run jokebench-freeze.ts first.");
const db = new DatabaseSync(BENCH_DB, { timeout: 30_000 });
const field = opponents(v1), byModel = new Map(field.map((m) => [m.model, m]));
type Player = Pick<FrozenModel, "model" | "lost" | "jokes">;
let players: Player[];
if (values.replay) {
  const again = byModel.get(values.replay);
  if (!again) throw new Error("--replay needs one of the 50 opponents.");
  players = [again];
} else {
  const ready = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'newcomers'").get() ? (db.prepare("SELECT model FROM newcomers WHERE plays = 1").all() as { model: string }[]) : [];
  players = ready.map(({ model }) => ({
    model, jokes: (db.prepare("SELECT text FROM jokes WHERE model = ? ORDER BY n").all(model) as { text: string | null }[]).map((r) => r.text),
    lost: Object.fromEntries((db.prepare("SELECT n, why FROM lost_jokes WHERE model = ?").all(model) as { n: number; why: string }[]).map((r) => [r.n, r.why])),
  }));
  if (players.length === 0) console.log("No new model has reached the head-to-heads.");
}

for (const player of players) {
  const board = `${values.replay ? "replay" : "v1"}:${player.model}`;
  if (!db.prepare("SELECT 1 FROM duels WHERE board = ?").get(board)) {
    // Every opponent four times (fewer extra ones in a replay, where the model cannot meet itself), never the same one twice on a subject.
    const rng = new Rng(hash32(`jokebench-v1:${player.model}`)), others = field.filter((m) => m.model !== player.model).map((m) => m.model);
    const shuffle = <T>(list: readonly T[]): T[] => { const left = [...list], out: T[] = []; while (left.length) out.push(left.splice(left.indexOf(rng.pick(left)), 1)[0]!); return out; };
    const order: string[] = [];
    while (order.length < 200) { const round = shuffle(others); if (round[0] !== order.at(-1)) order.push(...round); }
    db.exec("BEGIN");
    for (let i = 0; i < 200; i++) {
      const pair = i % 2 ? [player.model, order[i]!] : [order[i]!, player.model];
      db.prepare("INSERT INTO duels (n, a, b, board) VALUES (?, ?, ?, ?)").run(Math.floor(i / 2) + 1, pair[0]!, pair[1]!, board);
    }
    db.exec("COMMIT");
  }
  const side = (model: string, n: number) => { const m = model === player.model ? player : byModel.get(model)!; return { lost: m.lost[n] !== undefined || m.jokes[n - 1] === null, text: m.jokes[n - 1] ?? "" }; };
  const duels = (db.prepare("SELECT id, n, a, b FROM duels WHERE board = ? ORDER BY id").all(board) as { id: number; n: number; a: string; b: string }[]).map((d) => ({ ...d, left: side(d.a, d.n), right: side(d.b, d.n) }));
  const votes = () => new Map((db.prepare("SELECT v.duel, v.winner FROM duel_votes v JOIN duels d ON d.id = v.duel WHERE d.board = ? AND v.judge = ?").all(board, v1.judge) as { duel: number; winner: "a" | "b" }[]).map((r) => [r.duel, r.winner]));
  if (values.judge) {
    const done = votes(), save = db.prepare("INSERT OR REPLACE INTO duel_votes VALUES (?, ?, 0, ?)");
    // Mixed up, so that a call does not hold both of a subject's pairs.
    const todo = duels.filter((d) => !d.left.lost && !d.right.lost && !done.has(d.id)).sort((p, q) => (Math.imul(p.id, 2654435761) >>> 0) - (Math.imul(q.id, 2654435761) >>> 0));
    const calls = Array.from({ length: Math.ceil(todo.length / 10) }, (_, i) => todo.slice(i * 10, i * 10 + 10));
    let stopped = "";
    await Promise.all(Array.from({ length: 5 }, async () => {
      for (let call = calls.shift(); call && !stopped; call = calls.shift()) for (let attempt = 1; attempt <= 3 && !stopped; attempt++) {
        try {
          const picks = readPicks(await askCodex(v1.judge, duelPrompt(call.map((d) => [d.left.text, d.right.text]))), call.length);
          if (!picks) continue;
          call.forEach((d, i) => save.run(v1.judge, d.id, picks[i] === 1 ? "a" : "b"));
          break;
        } catch (error) {
          const why = String(error).slice(0, 250);
          if (/usage limit/i.test(why) || attempt === 3) stopped = why; else await new Promise((done) => setTimeout(done, attempt * 5000));
        }
      }
    }));
    if (stopped) console.log(`Stopped: ${stopped}`);
  }
  const cast = votes();
  const won = duels.flatMap((d) => { const o = outcome(d.left, d.right, cast.get(d.id)); return o ? [d.a === player.model ? o.a : o.b] : []; });
  const share = won.reduce((s, w) => s + w, 0) / Math.max(1, won.length);
  // A few unreadable answers do not matter; many do, since the duels settled unseen would then count for too much.
  const enough = won.length >= 190;
  if (!values.replay) db.prepare("UPDATE newcomers SET wins = ? WHERE model = ?").run(enough ? share : null, player.model);
  console.log(`${player.model}: ${enough ? `won ${(100 * share).toFixed(0)} ± ${(196 * Math.sqrt((share * (1 - share)) / won.length)).toFixed(0)}` : "not finished"}, ${won.length} of ${duels.length} decided${values.replay ? `; frozen score ${(100 * byModel.get(player.model)!.wins!).toFixed(0)}` : ""}`);
}
db.close();
