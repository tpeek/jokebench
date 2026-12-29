-- Head-to-head verdicts between jokes (no winner: the judge changed its mind with the order), and the best list worked out from them.
CREATE TABLE comparisons (
  judge_id TEXT NOT NULL,
  first_id INTEGER NOT NULL REFERENCES jokes (id),
  second_id INTEGER NOT NULL REFERENCES jokes (id),
  winner_id INTEGER REFERENCES jokes (id),
  compared_at TEXT NOT NULL,
  PRIMARY KEY (judge_id, first_id, second_id)
) WITHOUT ROWID;

CREATE TABLE best (
  rank INTEGER PRIMARY KEY,
  joke_id INTEGER NOT NULL UNIQUE REFERENCES jokes (id)
);
