-- Safetygram 3 initial schema. All times are unix milliseconds unless noted.

CREATE TABLE accounts (
  account_id   INTEGER PRIMARY KEY,
  tg_user_id   INTEGER UNIQUE,
  label        TEXT NOT NULL,
  phone        TEXT,
  state        TEXT NOT NULL DEFAULT 'setup',   -- setup|active|paused|logged_out
  tdlib_dir    TEXT NOT NULL,
  created_at   INTEGER NOT NULL
) STRICT;

-- Every origin of data: each account's live session and each import run.
CREATE TABLE sources (
  id           INTEGER PRIMARY KEY,
  account_id   INTEGER NOT NULL REFERENCES accounts(account_id),
  kind         TEXT NOT NULL,                   -- live|tg_export_json|tg_export_html|sg2_mongo|sg1_sqlite
  label        TEXT,
  path         TEXT,
  fingerprint  BLOB,
  started_at   INTEGER,
  finished_at  INTEGER,
  stats_json   TEXT,
  state        TEXT NOT NULL DEFAULT 'pending'
) STRICT;
CREATE UNIQUE INDEX sources_live ON sources (account_id) WHERE kind = 'live';
CREATE UNIQUE INDEX sources_fingerprint ON sources (account_id, kind, fingerprint) WHERE fingerprint IS NOT NULL;

-- Telegram users are global. Identity columns hold the latest *known* identity:
-- they are never blanked when an account is deleted.
CREATE TABLE users (
  user_id          INTEGER PRIMARY KEY,
  first_seen_at    INTEGER NOT NULL,
  is_bot           INTEGER NOT NULL DEFAULT 0,
  is_contact       INTEGER NOT NULL DEFAULT 0,
  first_name       TEXT,
  last_name        TEXT,
  username         TEXT,
  phone            TEXT,
  bio              TEXT,
  photo_media_id   INTEGER,
  identity_at      INTEGER,                    -- observed_at of the snapshot the identity columns came from
  deleted_at       INTEGER,                    -- sticky
  deleted_how      TEXT,                       -- live_update|refresh_sweep|imported
  last_active_at   INTEGER,
  last_refreshed_at INTEGER
) STRICT;
CREATE INDEX users_deleted ON users (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX users_phone ON users (phone) WHERE phone IS NOT NULL AND phone <> '';

CREATE TABLE user_snapshots (
  user_id        INTEGER NOT NULL,
  account_id     INTEGER NOT NULL,
  observed_at    INTEGER NOT NULL,
  user_type      TEXT NOT NULL,                -- regular|bot|deleted|unknown
  first_name     TEXT,
  last_name      TEXT,
  username       TEXT,
  phone          TEXT,
  bio            TEXT,
  photo_media_id INTEGER,
  hash           BLOB NOT NULL,
  source_id      INTEGER NOT NULL,
  PRIMARY KEY (user_id, account_id, observed_at)
) STRICT;

CREATE TABLE chats (
  account_id      INTEGER NOT NULL,
  chat_id         INTEGER NOT NULL,
  kind            TEXT NOT NULL,               -- private|secret|bot|basic_group|supergroup|channel
  peer_user_id    INTEGER,
  title           TEXT,
  photo_media_id  INTEGER,
  first_seen_at   INTEGER NOT NULL,
  last_message_at INTEGER,                     -- unix seconds of newest logged message
  message_count   INTEGER NOT NULL DEFAULT 0,
  deleted_count   INTEGER NOT NULL DEFAULT 0,
  wiped_at        INTEGER,
  PRIMARY KEY (account_id, chat_id)
) STRICT;
CREATE INDEX chats_recent ON chats (account_id, last_message_at DESC);
CREATE INDEX chats_peer ON chats (peer_user_id) WHERE peer_user_id IS NOT NULL;

CREATE TABLE chat_snapshots (
  account_id     INTEGER NOT NULL,
  chat_id        INTEGER NOT NULL,
  observed_at    INTEGER NOT NULL,
  title          TEXT,
  description    TEXT,
  photo_media_id INTEGER,
  hash           BLOB NOT NULL,
  source_id      INTEGER NOT NULL,
  PRIMARY KEY (account_id, chat_id, observed_at)
) STRICT;

CREATE TABLE messages (
  id                  INTEGER PRIMARY KEY,
  account_id          INTEGER NOT NULL,
  chat_id             INTEGER NOT NULL,
  message_id          INTEGER,                 -- tdlib id (server id << 20); NULL for id-less legacy rows
  date                INTEGER NOT NULL,        -- unix SECONDS
  sender_user_id      INTEGER,
  sender_chat_id      INTEGER,
  is_outgoing         INTEGER NOT NULL DEFAULT 0,
  kind                TEXT NOT NULL,
  text                TEXT,                    -- latest version
  search_text         TEXT,                    -- latest + any edited-away text, for FTS
  reply_to_chat_id    INTEGER,
  reply_to_message_id INTEGER,
  media_album_id      TEXT,
  forward_json        TEXT,
  extra_json          TEXT,                    -- poll/location/contact/etc summary
  raw                 BLOB,                    -- zstd(JSON) of the original payload
  edit_count          INTEGER NOT NULL DEFAULT 0,
  edited_at           INTEGER,                 -- unix seconds
  deleted_at          INTEGER,                 -- sticky
  deleted_how         TEXT,
  fingerprint         BLOB NOT NULL,
  first_source_id     INTEGER NOT NULL,
  observed_at         INTEGER NOT NULL,
  UNIQUE (account_id, chat_id, message_id)
) STRICT;
CREATE INDEX messages_chat_time ON messages (account_id, chat_id, date);  -- rowid is implicit: serves ORDER BY date, id
CREATE INDEX messages_fingerprint ON messages (account_id, chat_id, fingerprint);
CREATE INDEX messages_deleted ON messages (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX messages_sender ON messages (sender_user_id, date);

CREATE TABLE message_versions (
  message_rowid INTEGER NOT NULL,
  version_at    INTEGER NOT NULL,              -- unix ms (message date for the original)
  text          TEXT,
  raw           BLOB,
  source_id     INTEGER NOT NULL,
  PRIMARY KEY (message_rowid, version_at)
) STRICT;

CREATE TABLE message_sources (
  message_rowid INTEGER NOT NULL,
  source_id     INTEGER NOT NULL,
  PRIMARY KEY (message_rowid, source_id)
) STRICT, WITHOUT ROWID;

CREATE VIRTUAL TABLE messages_fts USING fts5(
  search_text,
  content = 'messages',
  content_rowid = 'id',
  tokenize = 'trigram remove_diacritics 1'
);
CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages WHEN new.search_text IS NOT NULL BEGIN
  INSERT INTO messages_fts (rowid, search_text) VALUES (new.id, new.search_text);
END;
CREATE TRIGGER messages_fts_au AFTER UPDATE OF search_text ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, search_text)
    SELECT 'delete', old.id, old.search_text WHERE old.search_text IS NOT NULL;
  INSERT INTO messages_fts (rowid, search_text)
    SELECT new.id, new.search_text WHERE new.search_text IS NOT NULL;
END;
CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages WHEN old.search_text IS NOT NULL BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
END;

CREATE TABLE media (
  id            INTEGER PRIMARY KEY,
  tg_unique_id  TEXT UNIQUE,
  kind          TEXT NOT NULL,                 -- photo|video|...|profile_photo|chat_photo|thumbnail
  sha256        BLOB,
  size          INTEGER,
  mime          TEXT,
  ext           TEXT,
  width         INTEGER,
  height        INTEGER,
  duration      REAL,
  file_name     TEXT,
  state         TEXT NOT NULL DEFAULT 'pending',
  stored_at     INTEGER,
  purge_after   INTEGER,
  pinned        INTEGER NOT NULL DEFAULT 0,
  error         TEXT
) STRICT;
CREATE INDEX media_sha ON media (sha256) WHERE sha256 IS NOT NULL;
CREATE INDEX media_purge ON media (purge_after) WHERE purge_after IS NOT NULL AND pinned = 0 AND state = 'stored';
CREATE INDEX media_state ON media (state);

-- tdlib file ids are per client session, so they are stored per account.
CREATE TABLE media_tg (
  media_id    INTEGER NOT NULL,
  account_id  INTEGER NOT NULL,
  tg_file_id  INTEGER NOT NULL,
  PRIMARY KEY (media_id, account_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE message_media (
  message_rowid INTEGER NOT NULL,
  media_id      INTEGER NOT NULL,
  role          TEXT NOT NULL,                 -- main|thumbnail|cover
  PRIMARY KEY (message_rowid, media_id, role)
) STRICT, WITHOUT ROWID;
CREATE INDEX message_media_by_media ON message_media (media_id);

CREATE TABLE events (
  id           INTEGER PRIMARY KEY,
  account_id   INTEGER NOT NULL,
  at           INTEGER NOT NULL,
  chat_id      INTEGER,
  user_id      INTEGER,
  kind         TEXT NOT NULL,
  detail_json  TEXT,
  alerted_at   INTEGER,
  dismissed_at INTEGER,
  silent       INTEGER NOT NULL DEFAULT 0     -- informational only, never alerted (e.g. historical import findings)
) STRICT;
CREATE INDEX events_at ON events (at DESC);
CREATE INDEX events_chat ON events (account_id, chat_id, at) WHERE chat_id IS NOT NULL;
CREATE INDEX events_user ON events (user_id, at) WHERE user_id IS NOT NULL;
CREATE INDEX events_pending ON events (kind) WHERE alerted_at IS NULL AND silent = 0;

-- scope 0 = global; otherwise account_id
CREATE TABLE settings (
  scope      INTEGER NOT NULL DEFAULT 0,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (scope, key)
) STRICT;

CREATE TABLE chat_policies (
  account_id  INTEGER NOT NULL,
  chat_id     INTEGER NOT NULL,
  policy_json TEXT NOT NULL,
  PRIMARY KEY (account_id, chat_id)
) STRICT;

CREATE TABLE web_sessions (
  token_hash  BLOB PRIMARY KEY,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  ip          TEXT,
  user_agent  TEXT
) STRICT;
