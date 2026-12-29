import "@fontsource-variable/shantell-sans/bnce.css";
import "./styles.css";
import { lazy, StrictMode, Suspense, useEffect } from "react";
import { createRoot } from "react-dom/client";
import Bench from "./Bench.tsx";
import { Jokes } from "./Jokes.tsx";
import { Link, usePath } from "./router.tsx";

const Stats = lazy(() => import("./Stats.tsx"));

/** Any other address shows the first one. */
const PAGES = [
  { path: "/", name: "Rankings" },
  { path: "/jokes", name: "Jokes" },
  { path: "/stats", name: "Statistics" },
];

function App() {
  const path = usePath().replace(/(.)\/$/, "$1");
  // A single joke, such as /j/4, belongs to the jokes page.
  const current = PAGES.find((p) => p.path === (/^\/j\/\d+$/.test(path) ? "/jokes" : path)) ?? PAGES[0]!;
  useEffect(() => {
    document.title = current.path === "/" ? "JokeBench" : `${current.name} | JokeBench`;
  }, [current]);
  return (
    <>
      <header className="site-header">
        <Link to="/" className="wordmark">JokeBench</Link>
        <nav>{PAGES.map((p) => <Link key={p.path} to={p.path} aria-current={p === current ? "page" : undefined}>{p.name}</Link>)}</nav>
      </header>
      {current.path === "/" && <Bench />}
      {current.path === "/jokes" && <Jokes path={path} />}
      {current.path === "/stats" && (
        <Suspense fallback={<main className="stats" aria-busy="true" />}>
          <Stats />
        </Suspense>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
