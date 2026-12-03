CREATE TABLE IF NOT EXISTS events (
  code TEXT PRIMARY KEY NOT NULL,
  settings TEXT NOT NULL,
  manager_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS responses (
  event_code TEXT NOT NULL REFERENCES events(code) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slots TEXT NOT NULL,
  owner_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (event_code, name)
);
