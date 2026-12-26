CREATE TABLE stripe_customer_links (
  household_id TEXT PRIMARY KEY REFERENCES households(id),
  stripe_customer_id TEXT NOT NULL UNIQUE,
  linked_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
