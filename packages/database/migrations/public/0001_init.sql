-- Tables a website server would need. Worker-only tables are kept apart in ../worker.

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

-- O(1) totals, maintained by the triggers below.
CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
INSERT INTO counters VALUES ('published', 0), ('likes', 0), ('dislikes', 0);

-- Only published jokes get a row, so ids stay dense and a random id is a uniform random joke.
CREATE TABLE jokes (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'hidden', 'removed')),
  model TEXT NOT NULL,
  strategy TEXT NOT NULL,
  prompt_meta TEXT NOT NULL,
  humor_score REAL,
  moderation_status TEXT NOT NULL,
  like_count INTEGER NOT NULL DEFAULT 0,
  dislike_count INTEGER NOT NULL DEFAULT 0,
  ranking_score REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  published_at TEXT NOT NULL
);
CREATE INDEX jokes_ranking ON jokes (ranking_score DESC, like_count DESC, id)
  WHERE status = 'published' AND ranking_score > 0;
CREATE INDEX jokes_voted ON jokes (model, strategy, like_count, dislike_count)
  WHERE like_count + dislike_count > 0;
CREATE INDEX jokes_scored ON jokes (humor_score) WHERE humor_score IS NOT NULL;

CREATE TABLE votes (
  joke_id INTEGER NOT NULL REFERENCES jokes (id),
  visitor_id TEXT NOT NULL,
  value INTEGER NOT NULL CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (joke_id, visitor_id)
) WITHOUT ROWID;

CREATE TABLE reports (
  id INTEGER PRIMARY KEY,
  joke_id INTEGER NOT NULL REFERENCES jokes (id),
  visitor_id TEXT NOT NULL,
  network_hash TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'open' CHECK (review_status IN ('open', 'kept', 'removed')),
  UNIQUE (joke_id, visitor_id)
);
CREATE INDEX reports_open ON reports (joke_id, network_hash) WHERE review_status = 'open';

-- Pre-aggregated generation results, so the statistics page never scans attempts.
CREATE TABLE generation_hourly (
  hour TEXT NOT NULL,
  model TEXT NOT NULL,
  strategy TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  candidates INTEGER NOT NULL DEFAULT 0,
  accepted INTEGER NOT NULL DEFAULT 0,
  structure INTEGER NOT NULL DEFAULT 0,
  exact INTEGER NOT NULL DEFAULT 0,
  moderation INTEGER NOT NULL DEFAULT 0,
  near INTEGER NOT NULL DEFAULT 0,
  semantic INTEGER NOT NULL DEFAULT 0,
  quarantined INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, model, strategy)
) WITHOUT ROWID;

CREATE TRIGGER jokes_insert AFTER INSERT ON jokes WHEN new.status = 'published' BEGIN
  UPDATE counters SET value = value + 1 WHERE name = 'published';
  INSERT INTO counters VALUES ('category:' || new.category, 1) ON CONFLICT (name) DO UPDATE SET value = value + 1;
END;
CREATE TRIGGER jokes_status AFTER UPDATE OF status ON jokes
WHEN (old.status = 'published') <> (new.status = 'published') BEGIN
  UPDATE counters SET value = value + iif(new.status = 'published', 1, -1)
    WHERE name IN ('published', 'category:' || new.category);
END;

CREATE TRIGGER votes_insert AFTER INSERT ON votes BEGIN
  UPDATE jokes SET like_count = like_count + (new.value = 1), dislike_count = dislike_count + (new.value = -1) WHERE id = new.joke_id;
  UPDATE counters SET value = value + 1 WHERE name = iif(new.value = 1, 'likes', 'dislikes');
END;
CREATE TRIGGER votes_update AFTER UPDATE OF value ON votes WHEN old.value <> new.value BEGIN
  UPDATE jokes SET like_count = like_count + new.value, dislike_count = dislike_count - new.value WHERE id = new.joke_id;
  UPDATE counters SET value = value + iif(name = 'likes', new.value, -new.value) WHERE name IN ('likes', 'dislikes');
END;
CREATE TRIGGER votes_delete AFTER DELETE ON votes BEGIN
  UPDATE jokes SET like_count = like_count - (old.value = 1), dislike_count = dislike_count - (old.value = -1) WHERE id = old.joke_id;
  UPDATE counters SET value = value - 1 WHERE name = iif(old.value = 1, 'likes', 'dislikes');
END;
