CREATE TABLE removed_duplicates (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('dog')),
  resource_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  removed_by TEXT NOT NULL REFERENCES users(id),
  removed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX removed_duplicates_removed ON removed_duplicates(removed_at);
