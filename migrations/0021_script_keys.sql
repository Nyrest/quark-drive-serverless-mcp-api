-- A local script makes its own secret. The app it works for registers the digest.
CREATE TABLE script_keys (
 digest TEXT PRIMARY KEY CHECK(length(digest)=64),
 kind TEXT NOT NULL CHECK(kind IN ('oauth','pat')),
 principal TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX script_key_expiry ON script_keys(expires_at);
