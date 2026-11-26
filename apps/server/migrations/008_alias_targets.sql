-- Who was merged into a person, and which chats into a chat: looked up per
-- row on the People page (the merged count) and when merging again. Without
-- these, each lookup scans every alias, which stalls the server once there
-- are many merges.
CREATE INDEX user_aliases_to ON user_aliases (to_user_id);
CREATE INDEX chat_aliases_to ON chat_aliases (account_id, to_chat_id);
