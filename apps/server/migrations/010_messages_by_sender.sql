-- A chat's messages from one person (the chat view filtered to them).
CREATE INDEX messages_chat_sender ON messages (account_id, chat_id, sender_user_id, date);
