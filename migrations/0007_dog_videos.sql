CREATE TABLE dog_videos (
  id TEXT PRIMARY KEY,
  dog_id TEXT NOT NULL REFERENCES dogs(id),
  author_id TEXT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  youtube_id TEXT NOT NULL CHECK (length(youtube_id) = 11),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  removed_at TEXT
);
CREATE INDEX dog_videos_dog ON dog_videos(dog_id, created_at);
