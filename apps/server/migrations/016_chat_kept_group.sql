-- When the user chose to keep a chat an import made up as a group (unix ms):
-- the Tools page stops suggesting it is a private chat.
ALTER TABLE chats ADD COLUMN kept_group_at INTEGER;
