ALTER TABLE share_incremental ADD COLUMN active_job TEXT;
ALTER TABLE share_incremental ADD COLUMN claimed_by TEXT;
ALTER TABLE share_incremental ADD COLUMN claimed_at INTEGER;
CREATE UNIQUE INDEX share_active_job ON share_incremental(active_job) WHERE active_job IS NOT NULL;

-- A delayed receipt must not start a job after an abandoned reservation was replaced.
CREATE TRIGGER share_revision_receipt BEFORE INSERT ON job_starts
WHEN NEW.operation = 'share.save_update'
AND NOT EXISTS (SELECT 1 FROM share_incremental WHERE active_job = NEW.id AND claimed_by = NEW.principal)
BEGIN
  SELECT RAISE(ABORT, 'Share revision was already claimed');
END;
