-- Pairs of people the user said are not the same person, so the duplicate
-- finder stops suggesting them. user_a < user_b.
CREATE TABLE merge_dismissals (
  user_a       INTEGER NOT NULL,
  user_b       INTEGER NOT NULL,
  dismissed_at INTEGER NOT NULL,
  PRIMARY KEY (user_a, user_b)
) STRICT;
