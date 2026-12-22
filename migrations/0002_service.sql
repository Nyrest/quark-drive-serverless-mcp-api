-- All service timestamps use Unix milliseconds. Better Auth owns its own date encoding.
CREATE TABLE installation (
 id INTEGER PRIMARY KEY CHECK(id=1), user_id TEXT NOT NULL UNIQUE,
 origin TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE personal_tokens (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT UNIQUE NOT NULL,
 last_four TEXT NOT NULL CHECK(length(last_four)=4), scopes TEXT NOT NULL CHECK(json_valid(scopes)),
 created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK(expires_at>created_at AND expires_at<=created_at+31536000000),
 last_used_at INTEGER, revoked_at INTEGER
);
CREATE TABLE app_keys (
 slot TEXT PRIMARY KEY CHECK(slot IN ('current','previous')), client_id TEXT NOT NULL, sign_key TEXT NOT NULL,
 version TEXT NOT NULL, fetched_at INTEGER NOT NULL, last_checked_at INTEGER NOT NULL, last_error TEXT,
 rejected INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE confirmations (
 id TEXT PRIMARY KEY, principal TEXT NOT NULL, operation TEXT NOT NULL, digest TEXT NOT NULL,
 payload TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX confirmation_expiry ON confirmations(expires_at);
CREATE TABLE idempotency (
 principal TEXT NOT NULL, operation TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL,
 result TEXT, created_at INTEGER NOT NULL, PRIMARY KEY(principal,operation,key)
);
CREATE TABLE jobs (
 id TEXT PRIMARY KEY, principal TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, summary TEXT
);
CREATE INDEX owned_jobs ON jobs(principal,updated_at DESC);
CREATE TABLE transfers (
 id TEXT PRIMARY KEY, principal TEXT NOT NULL, direction TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
 size INTEGER, transferred INTEGER NOT NULL DEFAULT 0, state TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX owned_transfers ON transfers(principal,updated_at DESC);
CREATE TABLE google_clients (
 client_id TEXT PRIMARY KEY, callback TEXT NOT NULL, verified_at INTEGER, revoked_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE approved_hosts (host TEXT PRIMARY KEY, approved_at INTEGER NOT NULL);
