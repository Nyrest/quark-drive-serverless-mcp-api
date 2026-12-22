CREATE TABLE share_handles (
  id TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  account_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX share_handle_expiry ON share_handles(expires_at);

-- A single first submission per account and share, including concurrent callers.
CREATE TABLE share_incremental (
  account_key TEXT NOT NULL,
  pwd_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY(account_key, pwd_id)
);

CREATE TABLE share_assistant_results (
  job_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  part INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY(job_id, principal, part)
);
