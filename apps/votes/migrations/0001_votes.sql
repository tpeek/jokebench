-- One vote a visitor on each joke. The visitor is a random id made by their browser, and nothing else about them is kept.
-- Without a separate rowid or index, saving a vote counts as one written row, which is what the free plan limits.
CREATE TABLE IF NOT EXISTS votes (
  joke_id INTEGER NOT NULL,
  visitor TEXT NOT NULL,
  value INTEGER NOT NULL CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (joke_id, visitor)
) WITHOUT ROWID;
