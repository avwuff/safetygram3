-- The files a version of a message showed (JSON array of media ids), when an
-- edit replaced them. NULL: the version had the message's files.
ALTER TABLE message_versions ADD COLUMN media_json TEXT;
