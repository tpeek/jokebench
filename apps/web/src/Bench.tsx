import { useEffect, useState } from "react";
import type { JokeBench } from "@omj/shared";
import { api } from "./api.ts";

const count = (n: number) => n.toLocaleString();
const list = new Intl.ListFormat("en");

const QUESTION = "Which AI writes the best original jokes?";

export default function Bench() {
  const [bench, setBench] = useState<JokeBench | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setError(null);
    api.bench().then(setBench, (cause: Error) => setError(cause.message));
  }, [attempt]);

  if (error) {
    return (
      <main className="stats">
        <h1>{QUESTION}</h1>
        <p className="message">{error}</p>
        <div className="controls"><button type="button" className="vote" onClick={() => setAttempt((n) => n + 1)}>Try again</button></div>
      </main>
    );
  }
  if (!bench) return <main className="stats" aria-busy="true"><h1>{QUESTION}</h1></main>;

  const { ranked, others, subjects } = bench;
  const models = ranked.length + others.length;
  return (
    <main className="stats bench">
      <h1>{QUESTION} <span className="version">V{bench.version}</span></h1>

      <section aria-labelledby="ranking">
        <h2 id="ranking">The top {ranked.length}</h2>
        <p className="tally">Scores are out of 100. Open a model to read its best jokes.</p>
        <ol className="ranking">
          {ranked.map((m, i) => (
            <li key={`${m.maker} ${m.name}`}>
              <details open={i === 0}>
                <summary>
                  <span className="place">{i + 1}</span>
                  <span className="model"><b>{m.name}</b> <span className="tally">{m.maker}</span></span>
                  <span className="score">
                    <span className="score-track" aria-hidden="true"><span style={{ width: `${m.wins}%` }} /></span>
                    <b>{m.wins}</b>
                  </span>
                </summary>
                <div className="samples">
                  {m.jokes.map((joke) => <blockquote key={joke.text}>{joke.text}</blockquote>)}
                  <p className="tally">{repeats(m.repeats, subjects)}</p>
                </div>
              </details>
            </li>
          ))}
        </ol>
      </section>

      <section>
        <h2>The other {others.length} models</h2>
        <p>These didn't reach the final round. Their points are how many of their {subjects} jokes were both original and funnier than the middle joke of the whole test.</p>
        <details>
          <summary>Show all {others.length}</summary>
          <div className="scroll" tabIndex={0} role="region" aria-label="Other models table">
            <table className="figures">
              <thead><tr><th scope="col">Model</th><th scope="col">Points</th><th scope="col">Repeats</th></tr></thead>
              <tbody>
                {others.map((m) => (
                  <tr key={`${m.maker} ${m.name}`}>
                    <th scope="row">{m.name} <span className="tally">{m.maker}</span></th>
                    <td>{m.points}</td>
                    <td>{m.repeats}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </section>

      <section className="method">
        <h2>How it works</h2>
        <ol>
          <li><b>Everyone gets the same task.</b> {count(models)} models from {bench.companies} companies each wrote {subjects} short, family-friendly jokes, one about each of the same {subjects} subjects. Bad jokes stay in.</li>
          <li><b>Repeats lose.</b> A joke counts as a loss if it's already well known, or if models from at least two other companies wrote the same one.</li>
          <li><b>First, a quick rating.</b> An AI rater called Jev scores all {count(models * subjects)} jokes. The {bench.opponents} models with the most funny and original ones went through, and newer models have to match them.</li>
          <li><b>Then, head-to-heads.</b> GPT-6 Luna reads two jokes about the same subject and picks the funnier one, without knowing who wrote them. Each model has about 200 of these, always against those same {bench.opponents} models and the same jokes. Its score is how many of every 100 it won.</li>
        </ol>
      </section>

      <section className="method">
        <h2>How far to trust it</h2>
        <p>Adding a new model never changes the others' scores. If we change how scoring works, that will be version {bench.version + 1}.</p>
        {bench.askedAgain && bench.askedAgain.length > 0 && <p>A length limit of ours cut off some answers from {list.format(bench.askedAgain)}, so we asked again for those jokes.</p>}
        <p>Scores can be off by about 7 either way, so models a few places apart are too close to call.</p>
        <p>The judge is an AI, so you may well disagree with it. It's also made by OpenAI, whose models rank highly here. We looked for favoritism and didn't find any: against other companies, Claude's jokes won more often than OpenAI's.</p>
      </section>
      <p className="updated">Tested {new Date(`${bench.date}T12:00:00`).toLocaleDateString(undefined, { dateStyle: "long" })}</p>
    </main>
  );
}

const repeats = (n: number, of: number) =>
  n === 0 ? `None of its ${of} jokes were repeats.` : `${n} of its ${of} jokes ${n === 1 ? "was a repeat" : "were repeats"}.`;
