-- Fixed-window limits must apply across Worker isolates.
CREATE TABLE auth_attempts (
 bucket TEXT PRIMARY KEY, resets_at INTEGER NOT NULL, attempts INTEGER NOT NULL
);
CREATE INDEX auth_reset ON auth_attempts(resets_at);

CREATE TABLE app_activity (
 client_id TEXT PRIMARY KEY REFERENCES oauthClient(clientId) ON DELETE CASCADE,
 last_used_at INTEGER NOT NULL
);
CREATE INDEX oauth_access_expiry ON oauthAccessToken(expiresAt);
CREATE INDEX oauth_refresh_expiry ON oauthRefreshToken(expiresAt);
CREATE INDEX oauth_registration_time ON oauthClient(createdAt);

-- The preflight cleanup is not a lock. Bound concurrent anonymous registrations too.
CREATE TRIGGER registration_limit BEFORE INSERT ON oauthClient
WHEN NEW.userId IS NULL AND
 (SELECT COUNT(*) FROM oauthClient c WHERE c.userId IS NULL AND
 NOT EXISTS (SELECT 1 FROM oauthConsent WHERE clientId=c.clientId)) >= 128
BEGIN
 SELECT RAISE(ABORT, 'registration capacity reached');
END;

-- A refresh revocation also invalidates access issued before earlier rotations.
CREATE TRIGGER revoke_refresh_family AFTER UPDATE OF revoked ON oauthRefreshToken
WHEN NEW.revoked IS NOT NULL AND NEW.rotatedAt IS NULL
BEGIN
 DELETE FROM oauthAccessToken WHERE authorizationCodeId=NEW.authorizationCodeId;
END;
