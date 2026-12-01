-- Downloads that failed for a passing reason (network trouble, no current
-- Telegram reference) are tried again a few times, further apart each time.
-- `attempts` counts the tries that failed; `retry_at` (unix ms) is when the
-- next one is due, NULL when none is planned.
ALTER TABLE media ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media ADD COLUMN retry_at INTEGER;
CREATE INDEX media_retry ON media (retry_at) WHERE retry_at IS NOT NULL;

-- Downloads that already failed (or lost their reference) get their retries too.
UPDATE media SET retry_at = 0 WHERE state = 'failed' OR (state = 'pending' AND error IS NOT NULL);
