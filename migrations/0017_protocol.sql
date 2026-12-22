-- Legacy confirmations lack an account snapshot and must be reviewed again.
ALTER TABLE confirmations ADD COLUMN binding_digest TEXT;
ALTER TABLE jobs ADD COLUMN resumable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN pause_reason TEXT;
