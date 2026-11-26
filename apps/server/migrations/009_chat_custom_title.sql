-- A name chosen by the user for a group or channel, shown instead of its
-- Telegram title (which stays in chats.title and keeps being updated).
ALTER TABLE chats ADD COLUMN custom_title TEXT;
