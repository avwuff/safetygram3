-- Find a message by its Telegram id across an account's chats (matching an
-- imported chat to one already known by the messages they share).
CREATE INDEX messages_by_id ON messages (account_id, message_id) WHERE message_id IS NOT NULL;
