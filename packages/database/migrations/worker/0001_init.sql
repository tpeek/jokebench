-- Tables only the generation worker needs. At one million jokes they take far more space than the
-- jokes themselves, so they stay on the generation machine.

CREATE TABLE jobs (
  id INTEGER PRIMARY KEY,
  config TEXT NOT NULL,
  seed INTEGER NOT NULL,
  target INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running', 'paused', 'completed')),
  stop_reason TEXT,
  next_index INTEGER NOT NULL DEFAULT 0,
  accepted INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  resume_count INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE attempts (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs (id),
  attempt_index INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('started', 'done', 'failed')),
  tries INTEGER NOT NULL DEFAULT 1,
  model TEXT,
  strategy TEXT,
  seed INTEGER,
  prompt TEXT,
  params TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  duration_ms INTEGER,
  cost_usd REAL,
  accepted INTEGER NOT NULL DEFAULT 0,
  outcomes TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (job_id, attempt_index)
);
CREATE INDEX attempts_unfinished ON attempts (job_id, attempt_index) WHERE status = 'started';

-- Candidates that were not published but are worth keeping. Other rejected text is dropped.
CREATE TABLE candidates (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('held', 'quarantined', 'rewritable')),
  reason TEXT NOT NULL,
  context TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX candidates_status ON candidates (status, id);

CREATE TABLE evaluations (
  id INTEGER PRIMARY KEY,
  joke_id INTEGER NOT NULL REFERENCES jokes (id),
  evaluator_id TEXT NOT NULL,
  version TEXT NOT NULL,
  result TEXT NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  evaluated_at TEXT NOT NULL
);

CREATE TABLE spend (
  day TEXT NOT NULL,
  provider TEXT NOT NULL,
  usd REAL NOT NULL,
  PRIMARY KEY (day, provider)
) WITHOUT ROWID;

-- Duplicate detection indexes.
CREATE TABLE near_bands (band INTEGER NOT NULL, joke_id INTEGER NOT NULL, PRIMARY KEY (band, joke_id)) WITHOUT ROWID;
CREATE TABLE punchlines (hash INTEGER NOT NULL, joke_id INTEGER NOT NULL, PRIMARY KEY (hash, joke_id)) WITHOUT ROWID;
CREATE TABLE vectors (joke_id INTEGER PRIMARY KEY, full BLOB NOT NULL, punchline BLOB NOT NULL);
CREATE TABLE vector_buckets (bucket INTEGER NOT NULL, joke_id INTEGER NOT NULL, PRIMARY KEY (bucket, joke_id)) WITHOUT ROWID;
