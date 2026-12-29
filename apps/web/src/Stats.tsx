import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { CollectionStats, PerformanceRow, StatsResponse } from "@omj/shared";
import { api, LIVE } from "./api.ts";

const NONE = "No data yet";
const count = (n: number) => n.toLocaleString();
const percent = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : NONE);
const dollars = (n: number) => `$${n.toFixed(n > 0 && n < 1 ? 5 : 2)}`;
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1).replaceAll("_", " ");

const REJECTIONS: [keyof StatsResponse["rejections"], string][] = [
  ["structure", "Badly formed"],
  ["exact", "Exact duplicate"],
  ["near", "Near duplicate"],
  ["semantic", "Same idea as another joke"],
  ["moderation", "Not family-friendly"],
  ["quarantined", "Unsure, set aside"],
  ["held", "Waiting for a check"],
];

export default function Stats() {
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setError(null);
    api.stats().then(setStats, (cause: Error) => setError(cause.message));
  }, [attempt]);

  if (error) {
    return (
      <main className="stats">
        <h1>Statistics</h1>
        <p className="message">{error}</p>
        <div className="controls"><button type="button" className="vote" onClick={() => setAttempt((n) => n + 1)}>Try again</button></div>
      </main>
    );
  }
  if (!stats) return <main className="stats" aria-busy="true"><h1>Statistics</h1></main>;

  if (stats.collection) return <Collection stats={stats} collection={stats.collection} />;

  const r = stats.rejections;
  const votes = stats.likes + stats.dislikes;
  const accepted = stats.strategies.reduce((sum, s) => sum + s.accepted, 0);
  const scored = stats.humorScores.reduce((sum, b) => sum + b.count, 0);
  return (
    <main className="stats">
      <h1>Statistics</h1>
      {stats.demo && <p className="demo">Test data: these figures come from the template generator, not an AI model.</p>}
      <p className="hero-figure">
        <strong>{count(stats.published)}</strong> jokes published, {((stats.published / stats.goal) * 100).toFixed(2)}% of the way to one million
      </p>

      <dl className="tiles">
        <Tile label="Generation attempts" value={count(stats.attempts)} />
        <Tile label="Jokes accepted" value={percent(accepted, stats.candidates)} />
        <Tile label="Rejected as duplicates" value={percent(r.exact + r.near + r.semantic, stats.candidates)} />
        <Tile label="Rejected by moderation" value={percent(r.moderation, stats.candidates)} />
        <Tile label="Accepted per active hour" value={stats.perHour === null ? NONE : count(Math.round(stats.perHour))} />
        {LIVE && <Tile label="Votes" value={count(votes)} />}
        {LIVE && <Tile label="Votes that are likes" value={percent(stats.likes, votes)} />}
        <Tile label="Cost at API prices" value={dollars(stats.costUsd)} />
        <Tile label="Cost per accepted joke" value={accepted ? dollars(stats.costUsd / accepted) : NONE} />
      </dl>

      <section>
        <h2>Jokes accepted over time</h2>
        <ProgressChart points={stats.progress} />
      </section>
      <section>
        <h2>Why candidates were turned down</h2>
        <Bars rows={REJECTIONS.map(([key, name]) => ({ name, count: r[key] }))} total={stats.candidates} of="of all candidates" />
      </section>
      <section>
        <h2>Published jokes by subject</h2>
        {stats.categories.length === 0 && <p>No jokes have been published yet.</p>}
        <Bars rows={stats.categories.map((c) => ({ ...c, name: sentence(c.name) }))} total={stats.published} of="of published jokes" />
      </section>
      <Performance title="Strategies" first="Strategy" rows={stats.strategies.map((s) => ({ ...s, name: sentence(s.name) }))} />
      <Performance title="Models" first="Model" rows={stats.models} />
      <section>
        <h2>Automated humor scores</h2>
        {scored === 0 && <p>No jokes have been scored. Automated scoring hasn't been switched on.</p>}
        <Bars rows={stats.humorScores.map((b) => ({ name: `${b.bucket / 10} to ${(b.bucket + 1) / 10}`, count: b.count }))} total={scored} of="of scored jokes" />
      </section>
      <p className="updated">Updated {new Date(stats.generatedAt).toLocaleString()}</p>
    </main>
  );
}

/** For the full collection: who wrote it and what the AI rater makes of it. */
function Collection({ stats, collection }: { stats: StatsResponse; collection: CollectionStats }) {
  const { models, hidden, writers, ratings } = collection;
  const others = stats.published - writers.reduce((sum, w) => sum + w.jokes, 0);
  const rows = writers.map((w) => ({ name: w.name, count: w.jokes }));
  if (others > 0) rows.push({ name: `${count(models - writers.length)} other models`, count: others });
  return (
    <main className="stats">
      <h1>Statistics</h1>
      <p className="hero-figure"><strong>{count(stats.published)}</strong> jokes, all written by AI</p>
      <dl className="tiles">
        <Tile label="AI models that wrote them" value={count(models)} />
        <Tile label="Left out as unsuitable" value={count(hidden)} />
        {ratings && <Tile label="Rated by AI so far" value={count(ratings.rated)} />}
        {ratings && <Tile label="Average rating out of 5" value={ratings.average.toFixed(2)} />}
      </dl>
      <section>
        <h2>Who wrote the jokes</h2>
        <Bars rows={rows} total={stats.published} of="of all jokes" />
      </section>
      {ratings && (
        <section className="method">
          <h2>How funny are they?</h2>
          <p>An AI rater called Jev guessed how people would score {count(ratings.rated)} jokes out of 5. They were picked at random from the first million.</p>
          <Bars rows={ratings.steps.map((s) => ({ name: `${s.from.toFixed(1)} to ${(s.from + 0.5).toFixed(1)}`, count: s.count }))} total={ratings.rated} of="of rated jokes" />
          <div className="scroll" tabIndex={0} role="region" aria-label="Average rating by writer">
            <table className="figures">
              <thead><tr><th scope="col">Written by</th><th scope="col">Jokes rated</th><th scope="col">Average</th></tr></thead>
              <tbody>
                {writers.filter((w) => w.average !== null).map((w) => <tr key={w.name}><th scope="row">{w.name}</th><td>{count(w.rated)}</td><td>{w.average!.toFixed(2)}</td></tr>)}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <section>
        <h2>Jokes by subject</h2>
        <Bars rows={stats.categories.map((c) => ({ ...c, name: sentence(c.name) }))} total={stats.published} of="of all jokes" />
      </section>
      <p className="updated">Updated {new Date(stats.generatedAt).toLocaleString()}</p>
    </main>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Bars({ rows, total, of }: { rows: { name: string; count: number }[]; total: number; of: string }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <table className="bars">
      <tbody>
        {rows.map((row) => (
          <tr key={row.name} title={`${row.name}: ${count(row.count)}, ${percent(row.count, total)} ${of}`}>
            <th scope="row">{row.name}</th>
            <td>
              <div className="bar">
                <span style={{ width: `${(row.count / max) * 100}%` }} />
                <b>{count(row.count)}</b>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Performance({ title, first, rows }: { title: string; first: string; rows: PerformanceRow[] }) {
  return (
    <section>
      <h2>{title}</h2>
      {rows.length === 0 ? (
        <p>Nothing has been generated yet.</p>
      ) : (
        <div className="scroll" tabIndex={0} role="region" aria-label={`${title} table`}>
          <table className="figures">
            <thead>
              <tr>
                {[first, "Candidates", "Accepted", "Share accepted", ...(LIVE ? ["Votes", "Likes"] : []), "Cost"].map((h) => <th key={h} scope="col">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const votes = row.likes + row.dislikes;
                return (
                  <tr key={row.name}>
                    <th scope="row">{row.name}</th>
                    <td>{count(row.candidates)}</td>
                    <td>{count(row.accepted)}</td>
                    <td>{row.candidates ? percent(row.accepted, row.candidates) : "–"}</td>
                    {LIVE && <td>{count(votes)}</td>}
                    {LIVE && <td>{votes ? percent(row.likes, votes) : "–"}</td>}
                    <td>{dollars(row.costUsd)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Rounds up to a friendly axis maximum: 1, 2 or 5 times a power of ten. */
function niceCeiling(n: number): number {
  const power = 10 ** Math.floor(Math.log10(Math.max(1, n)));
  return [1, 2, 5, 10].map((m) => m * power).find((m) => m >= n)!;
}

function ProgressChart({ points }: { points: StatsResponse["progress"] }) {
  const hourly = points[0]?.t.includes("T") ?? false;
  const label = (t: string) =>
    new Date(t).toLocaleString(undefined, hourly ? { month: "short", day: "numeric", hour: "numeric" } : { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  if (points.length < 2) return <p>A chart appears here once the generator has run in two different hours.</p>;
  return (
    <>
      <LineChart points={points} label={label} />
      <details>
        <summary>Show as a table</summary>
        <table className="figures">
          <thead>
            <tr><th scope="col">{hourly ? "Hour" : "Day"}</th><th scope="col">Total accepted</th></tr>
          </thead>
          <tbody>
            {points.map((p) => <tr key={p.t}><th scope="row">{label(p.t)}</th><td>{count(p.total)}</td></tr>)}
          </tbody>
        </table>
      </details>
    </>
  );
}

const HEIGHT = 260;
const PAD = { left: 64, right: 16, top: 24, bottom: 32 };

function LineChart({ points, label }: { points: StatsResponse["progress"]; label: (t: string) => string }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  const last = points.length - 1;
  const times = points.map((p) => Date.parse(p.t));
  const span = times[last]! - times[0]!;
  const ceiling = niceCeiling(points[last]!.total);
  const x = (i: number) => PAD.left + ((times[i]! - times[0]!) / span) * (width - PAD.left - PAD.right);
  const y = (total: number) => HEIGHT - PAD.bottom - (total / ceiling) * (HEIGHT - PAD.top - PAD.bottom);
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.total).toFixed(1)}`).join("");

  const onPointerMove = (event: PointerEvent) => {
    const at = event.clientX - box.current!.getBoundingClientRect().left;
    setActive(points.reduce((best, _, i) => (Math.abs(x(i) - at) < Math.abs(x(best) - at) ? i : best), 0));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step) setActive((i) => Math.min(last, Math.max(0, i === null ? last : i + step)));
  };
  const at = active ?? last;
  return (
    <div
      ref={box} className="chart" tabIndex={0} role="group" aria-label="Line chart. Use the arrow keys to read each point."
      onPointerMove={onPointerMove} onPointerLeave={() => setActive(null)} onBlur={() => setActive(null)} onKeyDown={onKeyDown}
    >
      {width > 0 && (
        <svg width={width} height={HEIGHT} aria-hidden="true">
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line className="grid" x1={PAD.left} x2={width - PAD.right} y1={y(ceiling * f)} y2={y(ceiling * f)} />
              <text x={PAD.left - 10} y={y(ceiling * f) + 4} textAnchor="end">{count(ceiling * f)}</text>
            </g>
          ))}
          <text x={PAD.left} y={HEIGHT - 8}>{label(points[0]!.t)}</text>
          <text x={width - PAD.right} y={HEIGHT - 8} textAnchor="end">{label(points[last]!.t)}</text>
          <path className="area" d={`${line}L${x(last)},${y(0)}L${PAD.left},${y(0)}Z`} />
          <path className="line" d={line} />
          {active !== null && <line className="cross" x1={x(at)} x2={x(at)} y1={PAD.top} y2={HEIGHT - PAD.bottom} />}
          <circle className="dot" r="5" cx={x(at)} cy={y(points[at]!.total)} />
        </svg>
      )}
      {active !== null && (
        <div className="tooltip" role="status" style={x(at) > width / 2 ? { right: width - x(at) + 12 } : { left: x(at) + 12 }}>
          <b>{count(points[at]!.total)}</b> {label(points[at]!.t)}
        </div>
      )}
    </div>
  );
}
