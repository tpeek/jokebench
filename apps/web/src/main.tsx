import "@fontsource-variable/shantell-sans/bnce.css";
import "./styles.css";
import { lazy, StrictMode, Suspense, useEffect } from "react";
import { createRoot } from "react-dom/client";
import Bench from "./Bench.tsx";
import { Jokes } from "./Jokes.tsx";
import { Link, usePath } from "./router.tsx";
import { Top } from "./Top.tsx";

const Stats = lazy(() => import("./Stats.tsx"));

/** Any other address shows the first one. */
const PAGES = [
  { path: "/", name: "Rankings" },
  { path: "/jokes", name: "Jokes" },
  { path: "/top", name: "Top 10" },
  { path: "/stats", name: "Statistics" },
];

function App() {
  const path = usePath().replace(/(.)\/$/, "$1");
  // A single joke, such as /j/4, belongs to the jokes page.
  const current = PAGES.find((p) => p.path === (/^\/j\/\d+$/.test(path) ? "/jokes" : path)) ?? PAGES[0]!;
  useEffect(() => {
    document.title = current.path === "/" ? "AI Jokes" : `${current.name} | AI Jokes`;
  }, [current]);
  return (
    <>
      <header className="site-header">
        <Link to="/" className="wordmark">AI Jokes</Link>
        <nav>{PAGES.map((p) => <Link key={p.path} to={p.path} aria-current={p === current ? "page" : undefined}>{p.name}</Link>)}</nav>
      </header>
      {current.path === "/" && <Bench />}
      {current.path === "/jokes" && <Jokes path={path} />}
      {current.path === "/top" && <Top />}
      {current.path === "/stats" && (
        <Suspense fallback={<main className="stats" aria-busy="true" />}>
          <Stats />
        </Suspense>
      )}
      <footer className="site-footer">
        <a href="https://tylerpeek.com/projects/">Other projects</a>
        <a href="https://github.com/tpeek/jokebench">GitHub</a>
        <a className="coffee" href="https://ko-fi.com/tpeek" aria-label="Buy me a coffee" title="Buy me a coffee">☕</a>
      </footer>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
