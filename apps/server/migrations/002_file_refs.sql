-- tdlib file ids (file.id) are only valid within one tdlib session: after a
-- restart the same number can refer to a different file. Track which session
-- issued each id, and keep Telegram's persistent remote id so downloads can be
-- re-resolved instead of fetching whatever file now has that number.

ALTER TABLE media_tg ADD COLUMN tg_remote_id TEXT;
ALTER TABLE media_tg ADD COLUMN session_id TEXT;

-- 1 = bytes known to match tg_unique_id, 0 = stored before verification existed
-- (may be the wrong file), 2 = could not be re-checked (file gone on Telegram).
ALTER TABLE media ADD COLUMN verified INTEGER NOT NULL DEFAULT 1;
UPDATE media SET verified = 0 WHERE state = 'stored';
