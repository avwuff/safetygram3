-- A name chosen by the user, shown instead of the Telegram name (e.g. for a
-- deleted account whose name was never recorded).
ALTER TABLE users ADD COLUMN custom_name TEXT;

-- People merged into another one. Data arriving later for `from_user_id`
-- (live updates, re-imports) is applied to `to_user_id` instead.
CREATE TABLE user_aliases (
  from_user_id INTEGER PRIMARY KEY,
  to_user_id   INTEGER NOT NULL,
  merged_at    INTEGER NOT NULL
) STRICT;

-- Chats merged into another chat of the same account; same redirection.
CREATE TABLE chat_aliases (
  account_id   INTEGER NOT NULL,
  from_chat_id INTEGER NOT NULL,
  to_chat_id   INTEGER NOT NULL,
  merged_at    INTEGER NOT NULL,
  PRIMARY KEY (account_id, from_chat_id)
) STRICT;
