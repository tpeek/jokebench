import { useCallback, useEffect, useRef, useState } from "react";
import type { PublicJoke, RandomResponse, VoteValue } from "@omj/shared";
import { api, LIVE } from "./api.ts";
import { ReportDialog } from "./ReportDialog.tsx";
import { navigate } from "./router.tsx";
import { myVote, sendVote, VOTES_URL } from "./votes.ts";

/** Votes are only collected for now, so nobody sees how others voted. LIVE is the older version with its own server and counts. */
const VOTING = LIVE || VOTES_URL !== "";

type Site = Omit<RandomResponse, "joke">;

const SEEN_KEY = "seen-jokes";
const SEEN_LIMIT = 50;

function readSeen(): number[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((n) => Number.isInteger(n)) : [];
  } catch {
    return [];
  }
}
/** Recent jokes to skip: at most half the collection, so a small one never runs dry. */
const toSkip = (published: number) => readSeen().slice(0, Math.floor(published / 2));

function remember(id: number) {
  try {
    sessionStorage.setItem(SEEN_KEY, JSON.stringify([id, ...readSeen().filter((n) => n !== id)].slice(0, SEEN_LIMIT)));
  } catch {
    // Private windows may refuse storage. Repeats are then possible but harmless.
  }
}

export function Jokes({ path }: { path: string }) {
  const [joke, setJoke] = useState<PublicJoke | null>(null);
  const [site, setSite] = useState<Site | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [reporting, setReporting] = useState(false);
  const upcoming = useRef<Promise<RandomResponse> | null>(null);
  const latest = useRef(0);
  const published = useRef(0);
  const votes = useRef<Promise<unknown>>(Promise.resolve());
  const nextButton = useRef<HTMLButtonElement>(null);

  // So that Return and Space show the next joke straight away.
  useEffect(() => nextButton.current?.focus({ preventScroll: true }), []);

  const load = useCallback(async (fetchJoke: () => Promise<PublicJoke | null>) => {
    const ticket = ++latest.current;
    try {
      const next = await fetchJoke();
      if (ticket !== latest.current) return;
      setError(null);
      setNotice("");
      setJoke(next && !LIVE ? { ...next, myVote: myVote(next.id) } : next);
      if (next) remember(next.id);
      // Fetch the following joke now, so that the next click is instant.
      upcoming.current = api.random(toSkip(published.current));
      upcoming.current.catch(() => {});
    } catch (cause) {
      if (ticket !== latest.current) return;
      setJoke(null);
      setError((cause as Error).message);
    }
  }, []);

  const random = useCallback(
    () =>
      load(async () => {
        const ready = upcoming.current;
        upcoming.current = null;
        const fetchOne = () => api.random(toSkip(published.current));
        const { joke: next, ...rest } = await (ready ? ready.catch(fetchOne) : fetchOne());
        published.current = rest.published;
        setSite(rest);
        return next;
      }),
    [load],
  );

  const pathId = Number(/^\/j\/(\d{1,12})$/.exec(path)?.[1] ?? 0);
  useEffect(() => {
    if (pathId === 0) return void random();
    void load(() => api.joke(pathId));
    api.random([]).then(({ joke: _, ...rest }) => setSite(rest), () => {});
  }, [pathId, load, random]);

  const next = useCallback(() => {
    if (pathId) navigate("/jokes");
    else void random();
  }, [pathId, random]);

  const vote = useCallback(
    (value: 1 | -1) => {
      if (!joke) return;
      const before = joke;
      const chosen: VoteValue = joke.myVote === value ? 0 : value;
      const update = (change: (j: PublicJoke) => PublicJoke) => setJoke((j) => (j?.id === before.id ? change(j) : j));
      update((j) => ({
        ...j,
        myVote: chosen,
        likes: j.likes + Number(chosen === 1) - Number(j.myVote === 1),
        dislikes: j.dislikes + Number(chosen === -1) - Number(j.myVote === -1),
      }));
      setNotice("");
      // One at a time, so that quick changes of mind arrive in order.
      votes.current = votes.current.then(() =>
        (LIVE ? api.vote(before.id, chosen).then((saved) => update((j) => (j.myVote === saved.myVote ? saved : j))) : sendVote(before.id, chosen)).then(
          () => {},
          (cause: Error) => {
            update((j) => (j.myVote === chosen ? before : j));
            setNotice(`Your vote wasn't saved. ${cause.message}`);
          },
        ),
      );
    },
    [joke],
  );

  const empty = !joke && !error && site?.published === 0;
  return (
    <main className="home">
      <Progress site={site} />
      <section className="stage" aria-label="Joke">
        <div className="joke" aria-live="polite" aria-busy={!joke && !error && !empty}>
          {error && <p className="message">{error}</p>}
          {empty && <p className="message">No jokes have been published yet.</p>}
          {joke && <JokeText key={joke.id} text={joke.text} />}
        </div>
        <div className="controls">
          {VOTING && <><button type="button" className="vote" aria-pressed={joke?.myVote === 1} disabled={!joke} onClick={() => vote(1)}>
            <Thumb /> Like {LIVE && <span className="count">{(joke?.likes ?? 0).toLocaleString()}</span>}
          </button>
          <button type="button" className="vote" aria-pressed={joke?.myVote === -1} disabled={!joke} onClick={() => vote(-1)}>
            <Thumb down /> Dislike {LIVE && <span className="count">{(joke?.dislikes ?? 0).toLocaleString()}</span>}
          </button></>}
          <button ref={nextButton} type="button" className="next" onClick={next}>{error ? "Try another joke" : "Next joke"}</button>
        </div>
        {LIVE && <div className="footnote">
          {joke && <button type="button" className="quiet" onClick={() => setReporting(true)}>Report joke</button>}
        </div>}
        <p className="notice" role="status">{notice}</p>
      </section>
      {LIVE && reporting && joke && (
        <ReportDialog
          jokeId={joke.id}
          onClose={(sent) => {
            setReporting(false);
            if (sent) setNotice("Thanks. Your report was sent.");
          }}
        />
      )}
    </main>
  );
}

function JokeText({ text }: { text: string }) {
  const lines = text.split("\n");
  const length = text.length > 260 ? "long" : text.length > 130 ? "medium" : "short";
  return (
    <blockquote className={`joke-text ${length}`}>
      {lines.map((line, i) => (
        <p key={i} className={lines.length > 1 && i === lines.length - 1 ? "punchline" : undefined}>{line}</p>
      ))}
    </blockquote>
  );
}

function Progress({ site }: { site: Site | null }) {
  const published = site?.published ?? 0;
  const goal = site?.goal ?? 1_000_000;
  if (site && published >= goal) {
    return (
      <section className="progress" aria-label="Progress">
        <p><strong>{published.toLocaleString()}</strong> jokes, all written by AI</p>
        {site.demo && <p className="demo">Test data: these jokes were filled in from templates, not written by an AI model.</p>}
      </section>
    );
  }
  return (
    <section className="progress" aria-label="Progress">
      {site ? (
        <p><strong>{published.toLocaleString()}</strong> {published === 1 ? "joke" : "jokes"} so far, {Math.max(0, goal - published).toLocaleString()} to go</p>
      ) : (
        <p>&nbsp;</p>
      )}
      <div className="track" role="progressbar" aria-label="Jokes published" aria-valuemin={0} aria-valuemax={goal} aria-valuenow={published}>
        <div style={{ width: `${Math.min(100, (published / goal) * 100)}%` }} />
      </div>
      {site?.demo && <p className="demo">Test data: these jokes were filled in from templates, not written by an AI model.</p>}
    </section>
  );
}

function Thumb({ down = false }: { down?: boolean }) {
  return (
    <svg className={down ? "flip" : undefined} viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <path
        d="M7 11l4-8c1.700 0 2.700 1.200 2.500 2.800L13 9h5.700a2 2 0 0 1 2 2.300l-1.200 7a2 2 0 0 1-2 1.700H7zM7 11H4a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h3"
        fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round"
      />
    </svg>
  );
}
