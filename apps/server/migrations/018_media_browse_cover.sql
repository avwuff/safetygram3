-- The Media page reads only photo, video and GIF messages. These indexes hold
-- everything its filters look at, so a filter that matches little (one chat,
-- someone else's media) doesn't walk every message in the chat or account.
DROP INDEX IF EXISTS messages_visual;
CREATE INDEX messages_visual ON messages (date, account_id, is_outgoing, kind, chat_id) WHERE kind IN ('photo', 'video', 'video_note', 'animation');
CREATE INDEX messages_visual_chat ON messages (account_id, chat_id, date, is_outgoing, kind) WHERE kind IN ('photo', 'video', 'video_note', 'animation');
