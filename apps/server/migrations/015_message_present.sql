-- When Telegram last confirmed a message still exists (unix seconds): set when
-- a history download brings it down. It outweighs earlier signs it was
-- deleted, such as missing from a backup.
ALTER TABLE messages ADD COLUMN present_at INTEGER;
