import { useEffect, useState } from "react";
import type { PublicJoke } from "@omj/shared";
import { api } from "./api.ts";
import { Link } from "./router.tsx";

/** The first ten of best.json. Each opens on its own page, where it can be liked or reported. */
export function Top() {
  const [jokes, setJokes] = useState<PublicJoke[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setError(null);
    api.best().then((best) => setJokes(best.slice(0, 10)), (cause: Error) => setError(cause.message));
  }, [attempt]);

  return (
    <main className="stats" aria-busy={!jokes && !error}>
      <h1>Top 10 jokes</h1>
      {error && (
        <>
          <p className="message">{error}</p>
          <div className="controls"><button type="button" className="vote" onClick={() => setAttempt((n) => n + 1)}>Try again</button></div>
        </>
      )}
      {jokes?.length === 0 && <p className="message">No jokes have been ranked yet.</p>}
      {jokes && jokes.length > 0 && (
        <>
          <p className="tally">The highest-ranked jokes in our collection, written and judged by AI.</p>
          <ol className="top-jokes">
            {jokes.map((joke, i) => (
              <li key={joke.id}>
                <Link to={`/j/${joke.id}`}>
                  <span className="place" aria-hidden="true">{i + 1}</span>
                  <span className="top-joke">{joke.text}</span>
                </Link>
              </li>
            ))}
          </ol>
        </>
      )}
    </main>
  );
}
