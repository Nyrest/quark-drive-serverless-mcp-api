-- Immutable encrypted snapshots. Splitting the ciphertext keeps large plans
-- below the D1 per-row limit. Only cursors and unused previews expire.
CREATE TABLE file_snapshots (
  id TEXT NOT NULL,
  part INTEGER NOT NULL,
  expires INTEGER,
  cipher TEXT NOT NULL,
  PRIMARY KEY(id,part)
);
CREATE INDEX file_snapshots_expiry ON file_snapshots(expires) WHERE expires IS NOT NULL;

-- Store each identity once per traversal. Retrying the same cursor must not
-- filter rows first encountered by that very request.
CREATE TABLE file_seen (
  digest TEXT PRIMARY KEY,
  first_page INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX file_seen_expiry ON file_seen(expires);

CREATE TABLE rename_batches (
  account TEXT NOT NULL,
  batch TEXT NOT NULL,
  principal TEXT NOT NULL,
  revision INTEGER NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY(account,batch)
);
