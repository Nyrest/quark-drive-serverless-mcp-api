-- Pin one representation even when several ranges arrive concurrently.
ALTER TABLE transfers ADD COLUMN download_identity TEXT;
