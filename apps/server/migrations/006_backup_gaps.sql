-- When a backup was made, at the earliest (unix seconds; its newest message or
-- the date in its folder name). Filled in on first use.
ALTER TABLE sources ADD COLUMN taken_at INTEGER;

-- Which messages a source has (used to compare backups of the same chat).
CREATE INDEX message_sources_source ON message_sources (source_id, message_rowid);
