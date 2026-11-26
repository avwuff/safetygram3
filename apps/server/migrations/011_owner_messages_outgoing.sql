-- Messages from an account's own person are sent by that account. People
-- merged into you (e.g. an import's placeholder for you) left theirs as received.
UPDATE messages SET is_outgoing = 1
WHERE is_outgoing = 0
  AND sender_user_id IN (SELECT tg_user_id FROM accounts WHERE tg_user_id IS NOT NULL)
  AND sender_user_id = (SELECT a.tg_user_id FROM accounts a WHERE a.account_id = messages.account_id);
