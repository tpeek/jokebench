// JokeBench: asks again for the jokes that this project's own 6,000-token limit cut off. That was our mistake, not the models'. A model that
// lost jokes this way gets a second entry, its id plus "+redo": the same jokes as before, except that each request that was cut off is
// asked again whole, with the same words and settings and more room. An answer is only asked for again if it is cut off once more,
// never because of its jokes. Version 1's file does not change. The new entry then goes through the steps for a new model
// (jokebench-challenge.ts), and the page shows it in place of the old one.
// Usage: npx tsx --env-file=.env.local scripts/jokebench-redo.ts --paid-usd 5      caps everything the paid runs ever spend
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { bulkPrompt, type Subject } from "../apps/generator/src/bulk.ts";
import { BENCH_DB, frozen, readAnswer, REDO } from "./jokebench-lib.ts";

const cap = Number(parseArgs({ options: { "paid-usd": { type: "string" } } }).values["paid-usd"]);
if (!(cap > 0 && cap <= 10)) throw new Error("Give --paid-usd, up to 10.");
const OLD_LIMIT = 6000, MORE_ROOM = 20_000, TRIES = 3;
const db = new DatabaseSync(BENCH_DB, { timeout: 30_000 });
const v1 = frozen()!;
const cut = (db.prepare(`SELECT c.model, c.batch FROM calls c WHERE c.model LIKE 'openrouter/%' AND c.tokens_out >= ?
  AND EXISTS (SELECT 1 FROM jokes j WHERE j.model = c.model AND j.n BETWEEN c.batch * 10 + 1 AND c.batch * 10 + 10 AND j.text IS NULL) ORDER BY 1, 2`).all(OLD_LIMIT * 0.99) as { model: string; batch: number }[])
  .filter((c) => v1.models.some((m) => m.model === c.model));

interface Listed { id: string; pricing: { prompt: string; completion: string }; reasoning?: { mandatory?: boolean }; top_provider?: { max_completion_tokens?: number | null } }
const listed = new Map(((await (await fetch("https://openrouter.ai/api/v1/models")).json()) as { data: Listed[] }).data.map((m) => [m.id, m]));
interface Reply { error?: { message: string }; usage?: { cost?: number; completion_tokens?: number }; choices?: { finish_reason?: string; message?: { content?: string } }[] }
const charge = (model: string, usd: number, note: string | null) => db.prepare("INSERT INTO paid VALUES (?, ?, ?, ?)").run(model, usd, note, new Date().toISOString());
const spent = () => db.prepare("SELECT COALESCE(SUM(usd), 0) AS n FROM paid").get()!.n as number;

for (const model of new Set(cut.map((c) => c.model))) {
  const again = cut.filter((c) => c.model === model).map((c) => c.batch), id = model + REDO;
  // Everything that was not cut off is copied as it is. The scores were paid for already.
  const kept = `model = ? AND (n - 1) / 10 NOT IN (${again.join()})`;
  db.exec("BEGIN IMMEDIATE");
  db.prepare(`INSERT OR IGNORE INTO calls SELECT ?, batch, answer, seconds, tokens_out, 0, at FROM calls WHERE model = ? AND batch NOT IN (${again.join()})`).run(id, model);
  db.prepare(`INSERT OR IGNORE INTO jokes SELECT ?, n, text, problem FROM jokes WHERE ${kept}`).run(id, model);
  db.prepare(`INSERT OR IGNORE INTO scores SELECT ?, n, judge, score, 0 FROM scores WHERE ${kept}`).run(id, model);
  db.exec("COMMIT");

  const m = listed.get(model.slice("openrouter/".length));
  if (!m) { console.log(`${model} is no longer listed.`); continue; }
  const price = { prompt: Number(m.pricing.prompt) * 1.5, completion: Number(m.pricing.completion) * 1.5 };
  const room = Math.min(MORE_ROOM, m.top_provider?.max_completion_tokens ?? MORE_ROOM), worst = price.prompt * 600 + price.completion * room;
  const ask = async (prompt: string): Promise<Reply | string> => {
    try {
      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST", headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "content-type": "application/json" }, signal: AbortSignal.timeout(300_000),
        body: JSON.stringify({ model: m.id, messages: [{ role: "user", content: prompt }], temperature: 1, max_tokens: room, reasoning: m.reasoning?.mandatory ? { effort: "low" } : { enabled: false }, provider: { max_price: { prompt: price.prompt * 1e6, completion: price.completion * 1e6 } } }),
      });
      const body = (await response.json()) as Reply;
      return !response.ok || body.error ? `HTTP ${response.status} ${body.error?.message.slice(0, 150)}` : body;
    } catch (error) {
      // It may still have been billed.
      if (worst > 0) charge(id, worst, "no answer, charged in full");
      return String(error);
    }
  };
  for (const batch of again) {
    if (db.prepare("SELECT 1 FROM calls WHERE model = ? AND batch = ?").get(id, batch)) continue;
    const about = v1.subjects.slice(batch * 10, batch * 10 + 10).map((text): Subject => ({ first: { text } as Subject["first"] }));
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      if (spent() + worst > cap) throw new Error(`That could pass the $${cap} cap.`);
      const started = performance.now(), reply = await ask(bulkPrompt(about));
      if (typeof reply === "string") {
        console.log(`${id}, request ${batch}: the service failed (${reply}).`);
        await new Promise((done) => setTimeout(done, attempt * 10_000));
        continue;
      }
      const text = reply.choices?.[0]?.message?.content ?? "", tokens = reply.usage?.completion_tokens ?? 0, jokes = readAnswer(text);
      if (worst > 0) charge(id, reply.usage?.cost ?? worst, reply.usage?.cost === undefined ? "no cost given, charged in full" : null);
      const cutAgain = reply.choices?.[0]?.finish_reason === "length" || tokens >= room * 0.99;
      console.log(`${id}, request ${batch}: ${tokens} of ${room} tokens, ${jokes.filter((j) => j.text !== null).length} jokes${cutAgain ? ", cut off again" : ""}.`);
      if (cutAgain && attempt < TRIES) continue;
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO calls VALUES (?, ?, ?, ?, ?, 0, ?)").run(id, batch, text, (performance.now() - started) / 1000, tokens, new Date().toISOString());
      for (const [i, joke] of jokes.entries()) db.prepare("INSERT INTO jokes VALUES (?, ?, ?, ?)").run(id, batch * 10 + i + 1, joke.text, joke.problem);
      db.exec("COMMIT");
      break;
    }
  }
}
console.log(`Paid models: $${spent().toFixed(3)} of the $${cap} cap.`);
db.close();
