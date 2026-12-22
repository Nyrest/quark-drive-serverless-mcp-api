-- Keep the start request until the object's journal and alarm commit together.
CREATE TABLE job_starts (
  id TEXT PRIMARY KEY, principal TEXT NOT NULL, operation TEXT NOT NULL,
  key TEXT, result TEXT NOT NULL, pending TEXT,
  UNIQUE(principal,operation,key)
);
ALTER TABLE idempotency ADD COLUMN transfer_id TEXT;
CREATE INDEX owned_jobs_seek ON jobs(principal,updated_at DESC,id DESC);
