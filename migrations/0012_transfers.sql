ALTER TABLE transfers ADD COLUMN details TEXT NOT NULL DEFAULT '{}';
ALTER TABLE transfers ADD COLUMN lease TEXT;
ALTER TABLE transfers ADD COLUMN lease_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transfers ADD COLUMN progress_at INTEGER;
CREATE INDEX transfer_page ON transfers(principal,created_at DESC,id DESC);
CREATE INDEX dashboard_transfers ON transfers(created_at DESC,id DESC);
CREATE TABLE transfer_parts (
  job TEXT NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
  attempt TEXT NOT NULL,
  n INTEGER NOT NULL,
  grant_cipher TEXT,
  etag TEXT,
  PRIMARY KEY(job,attempt,n)
);
