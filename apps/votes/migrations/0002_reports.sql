-- One report a visitor on each joke; a second one replaces the reason. As with votes, the visitor is only a random id.
CREATE TABLE IF NOT EXISTS reports (
  joke_id INTEGER NOT NULL,
  visitor TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (joke_id, visitor)
) WITHOUT ROWID;
