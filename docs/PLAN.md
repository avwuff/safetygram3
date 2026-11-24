# Safetygram 3 — Rewrite Plan

Status: draft for review · 2026-11-23 · multi-account support added

Safetygram runs on its own in Docker and logs in to your Telegram account as a normal client through tdlib. It does three things:

1. **Logs every conversation, permanently.** Deletions and edits never remove data. They are recorded as events, so deleted messages still show (marked deleted), and edited messages keep every version.
2. **Detects when a chat is wiped** with "delete for both sides", and alerts you.
3. **Lets you browse and search the archive** in a web UI.

It also has to import old archives (Telegram Desktop exports, Safetygram v2 MongoDB, Safetygram v1 SQLite) and remove duplicates where they overlap. The importers are built in a later phase, but the data model below is designed for them from the start.

The old code in `legacy/` is a reference only. Nothing from it is reused directly.

---

## 1. Key decisions

### 1.1 Database: SQLite (WAL mode) + FTS5, media as files on disk

**Recommendation: one SQLite database file, run inside the app process through `better-sqlite3`.**

Why it suits this workload:

| Need | How SQLite meets it |
|---|---|
| Mostly appends, almost never changed | Rows are added in one growing order. Updates are rare: a deleted flag, an edit record. |
| Large history (tens of millions of messages) | Fine at that size, and a database of 50–100 GB is not a problem. Once media is moved out of the database, text history stays small: roughly 10M messages ≈ 5–10 GB. |
| Fast chat browsing | A `(chat_id, message_id)` index with cursor-based paging: each page is an index range read, at any depth. |
| Full-text search | FTS5 with the `trigram` tokenizer finds substrings in any language, including URLs, @handles and parts of words. |
| Low maintenance | No database server or container to run or tune. A backup is a single file (`VACUUM INTO`, or Litestream). |
| One process writing | Safetygram is the only writer. Writes are grouped into batched transactions. In WAL mode, readers (the web UI) never block the writer. |

**Why MongoDB slowed down** (from reading `legacy/`), so we avoid repeating it:
- All media sat inside the database (GridFS), so the database grew with every photo and video.
- Every incoming message triggered 6–10 separate queries (`count` followed by `findOne`, repeated for each user and chat lookup).
- The chat view paged with `skip`/`page`, which gets slower the further back you scroll.
- Every restart rewrote the search text of every message (`index.onstart`).
- There was no `(peer, createdAt)` index.

**Alternatives considered:**
- **PostgreSQL.** The right choice if we ever need several users, a database on another server, or several app instances writing at once. None of those apply. It would add a container plus tuning and maintenance. Its full-text search is also weaker for mixed-language substring matching unless we add extensions (pg_trgm, or ParadeDB for ranked search). Using Kysely (§1.3) as the query layer keeps a later move to Postgres possible.
- **ClickHouse / DuckDB.** Very good at append-only analytics. Weak at what we also need: changing single rows (deletion flags, media state), full-text search, and running embedded alongside the live logger. Not a good fit.

**Media storage: content-addressed files on disk.** Each file is named by the SHA-256 hash of its contents, so identical bytes are stored once, whatever their source (live capture, a Telegram export, or old GridFS data):

```
/data/media/ab/cd/abcdef0123….jpg     # sha256 of contents, original extension kept
```

The database stores only information about each file (hash, size, type, dimensions, duration, original file name, state). This also gives media deduplication across imports for free.

### 1.2 Frontend: React + Vite + TypeScript

- **React 19 + Vite**, built as a static single-page app that the server serves itself (no separate frontend server).
- **TanStack Query** for data fetching and caching; **TanStack Router** for typed routes.
- **TanStack Virtual** for chat timelines. A chat can hold 100k+ messages, so the timeline renders only the rows on screen and loads more in both directions, with jump-to-date.
- **Tailwind CSS + shadcn/ui** for components, with light and dark themes.
- Live updates (new messages, alerts, import progress) through **Server-Sent Events**.

Why not Vue 3 or Svelte? Both would work. React has the most mature tooling for virtualized two-way-scrolling lists, which is the hardest part of this UI, plus the biggest component ecosystem. The API types (§1.3) are shared with the frontend, so the client is fully typed whichever framework we use.

### 1.3 Backend: TypeScript on Node.js LTS

| Concern | Choice |
|---|---|
| Telegram | **`tdl` + `prebuilt-tdlib`**: maintained Node bindings for the current official tdlib, prebuilt for linux x64/arm64, so we no longer compile tdlib ourselves in Docker. Types come from `tdlib-types`. |
| HTTP | **Fastify 5** with **zod** schemas (shared with the frontend in `packages/shared`). |
| Database | **better-sqlite3** (fastest Node SQLite driver), queried with **Kysely** (typed SQL builder) plus plain-SQL migrations. FTS5 and triggers are written in raw SQL. |
| Raw payloads | The original tdlib JSON for each message is kept, zstd-compressed (Node's built-in zlib), so nothing is lost if the schema changes later. |
| Auth | One admin account. The password is set in a first-run wizard; there is **no default password**. It is hashed with Argon2id. Login uses an httpOnly, SameSite=strict session cookie. **Every route requires login, including media.** |
| Background work | `worker_threads` for imports and file hashing, so the logger never stalls. |

---

## 2. Architecture

A single container running a single Node process, with these modules:

```
┌──────────────────────────────── safetygram (Node) ───────────────────────────────┐
│                                                                                    │
│  telegram/        AccountManager → one tdl client per account · auth · normalizer  │
│      │  raw tdlib updates                                                          │
│      ▼                                                                             │
│  ingest/          normalize → MergeEngine.upsert*()  ◄──── importers/ (worker)     │
│      │                         (one write path for live AND imported data)         │
│      ▼                                                                             │
│  store/           SQLite (WAL) · batched writer · migrations · repositories       │
│                                                                                    │
│  media/           policy engine · download queue · CAS store · retention sweeper  │
│  detect/          deletion detector · chat-wipe classifier · offline reconcile    │
│  alerts/          Telegram bot · webhook/ntfy · in-app feed                        │
│  api/             Fastify REST + SSE · auth · static web app                       │
└────────────────────────────────────────────────────────────────────────────────────┘
        │ host bind mounts (paths set in .env, see compose.yaml)
        ├── /data                 SAFETYGRAM_DATA_DIR: local filesystem required (SQLite WAL)
        │   ├── safetygram.db (+ -wal, -shm)
        │   ├── tdlib/<account>/  one tdlib session + databases per account (encrypted with SAFETYGRAM_SECRET)
        │   └── backups/          nightly VACUUM INTO snapshots (optional)
        ├── /data/media           SAFETYGRAM_MEDIA_DIR: content-addressed media; can be a separate disk or NAS
        └── /imports              SAFETYGRAM_IMPORTS_DIR: drop folder for backups, mounted read-only
```

The container holds no state of its own: deleting and recreating it loses nothing. The app runs as `PUID:PGID`, so host folders stay owned by you. It serves `GET /healthz`, which reports whether the database is reachable and tdlib is connected, for the compose healthcheck.

**The core rule: live data and imported data are written through the same merge engine** (`MergeEngine`). Live tdlib messages are just one more source. Deduplication, edit history, sticky deletion flags and record-keeping about where data came from all live in one place, and every importer gets them automatically.

**Accounts:** an `AccountManager` runs one tdlib client per active account, each with its own session folder, update stream and `live` source. Every update is tagged with its `account_id` before the shared ingest code sees it, so ingest, media, detection and alerts don't need separate code per account. Accounts can be added, paused or logged out from the UI without a restart. The web login is separate from Telegram accounts: one admin manages all of them.

Port 40490 is published on `127.0.0.1` only by default. Telegram `api_id`/`api_hash` come from the user's own my.telegram.org app through env/config. No shared credentials are shipped (the old build shipped the author's app credentials and bot token).

---

## 3. Data model (SQLite, `STRICT` tables)

IDs follow **tdlib's canonical IDs** everywhere, so every source maps onto one shared key:

- `chat_id`: tdlib chat ID. Private chat = user_id. Basic group = `-group_id`. Supergroup/channel = `-1000000000000 - channel_id`. Secret chat = `-2000000000000 + secret_id`.
- `message_id`: tdlib message ID, which is the **server message ID × 2²⁰** (shifted left by 20 bits). Telegram exports use the server ID, so importers convert it.
- A message is uniquely identified by **`(account_id, chat_id, message_id)`**. The ID alone is not unique; the old code assumed it was.

**Multiple accounts.** Chat and message IDs only have meaning from one account's point of view. A private chat's `chat_id` is the other person's user ID, so if two of your accounts talk to the same person they share a `chat_id` but have different conversations. Private chats and basic groups also have their own message numbering for each account. Everything about chats, messages, events and policies is therefore keyed by `account_id`. Things that are the same for everyone are shared across accounts:
- **Users** (a Telegram user ID is global). Snapshots record which account saw them, because what you can see of someone, such as their phone number or a contact name, depends on the account.
- **Media bytes and `tg_unique_id`** (Telegram's `unique_id` is stable across accounts). A file seen by two accounts is stored once.
- **Search** across all accounts, or filtered to one.

A supergroup or channel that two of your accounts both belong to is logged once per account (two rows per message). That keeps each account's view and deletion history independent. The text duplication is small, and media is still stored only once.

```sql
CREATE TABLE accounts (
  account_id     INTEGER PRIMARY KEY,         -- internal id
  tg_user_id     INTEGER UNIQUE,              -- set once logged in
  label          TEXT NOT NULL,               -- "Personal", "Work"…
  phone          TEXT,
  state          TEXT NOT NULL,               -- setup|active|paused|logged_out
  tdlib_dir      TEXT NOT NULL,               -- /data/tdlib/<account_id>/
  created_at     INTEGER NOT NULL
) STRICT;

-- Who/what we've seen. Current state + append-only history of changes.
CREATE TABLE users (
  user_id        INTEGER PRIMARY KEY,
  first_seen_at  INTEGER NOT NULL,           -- unix ms
  is_bot         INTEGER NOT NULL DEFAULT 0,
  deleted_at     INTEGER,                     -- account deletion detected (sticky, never cleared)
  deleted_how    TEXT,                        -- live_update|refresh_sweep|imported
  last_active_at INTEGER                      -- last message/online status we saw from them
) STRICT;                                     -- "is self" = accounts.tg_user_id

CREATE TABLE user_snapshots (                 -- one row per *change*, deduped by hash
  user_id     INTEGER NOT NULL,
  account_id  INTEGER NOT NULL,               -- observer (visibility differs per account)
  observed_at INTEGER NOT NULL,
  user_type   TEXT NOT NULL,                  -- regular|bot|deleted|unknown
  first_name  TEXT, last_name TEXT, username TEXT, phone TEXT, bio TEXT,
  photo_media_id INTEGER,                     -- all NULL in a 'deleted' snapshot; see §5.1
  hash        BLOB NOT NULL,                  -- of the fields above
  source_id   INTEGER NOT NULL,
  PRIMARY KEY (user_id, account_id, observed_at)
) STRICT;

CREATE TABLE chats (
  account_id     INTEGER NOT NULL,
  chat_id        INTEGER NOT NULL,
  kind           TEXT NOT NULL,               -- private|secret|basic_group|supergroup|channel|bot
  peer_user_id   INTEGER,                     -- for private/secret
  first_seen_at  INTEGER NOT NULL,
  last_message_at INTEGER,
  message_count  INTEGER NOT NULL DEFAULT 0,  -- maintained by writer
  deleted_count  INTEGER NOT NULL DEFAULT 0,
  wiped_at       INTEGER,                     -- last detected full-chat deletion
  PRIMARY KEY (account_id, chat_id)
) STRICT;

CREATE TABLE chat_snapshots (                 -- title/photo/description changes
  account_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, observed_at INTEGER NOT NULL,
  title TEXT, description TEXT, photo_media_id INTEGER,
  hash BLOB NOT NULL, source_id INTEGER NOT NULL,
  PRIMARY KEY (account_id, chat_id, observed_at)
) STRICT;

-- Messages: append-mostly. rowid is used by FTS5.
CREATE TABLE messages (
  id              INTEGER PRIMARY KEY,        -- internal rowid
  account_id      INTEGER NOT NULL,
  chat_id         INTEGER NOT NULL,
  message_id      INTEGER,                    -- NULL only for id-less legacy rows
  date            INTEGER NOT NULL,           -- unix seconds (Telegram resolution)
  sender_user_id  INTEGER,
  sender_chat_id  INTEGER,
  is_outgoing     INTEGER NOT NULL,
  kind            TEXT NOT NULL,              -- text|photo|video|voice|video_note|sticker|animation|audio|document|poll|location|contact|service|...
  text            TEXT,                       -- searchable text (caption included)
  reply_to_chat_id INTEGER, reply_to_message_id INTEGER,
  media_album_id  INTEGER,
  forward_json    TEXT,                       -- normalized forward origin
  raw             BLOB,                       -- zstd(original tdlib/export JSON)
  edit_count      INTEGER NOT NULL DEFAULT 0,
  deleted_at      INTEGER,                    -- unix ms; sticky — never cleared
  deleted_how     TEXT,                       -- live_event|chat_wipe|offline_sweep|imported|missing_upstream
  fingerprint     BLOB NOT NULL,              -- fallback dedupe key, see §6
  first_source_id INTEGER NOT NULL,
  UNIQUE (account_id, chat_id, message_id)
) STRICT;
CREATE INDEX messages_chat_time  ON messages (account_id, chat_id, date, message_id);
CREATE INDEX messages_fingerprint ON messages (account_id, chat_id, fingerprint);
CREATE INDEX messages_deleted    ON messages (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX messages_sender     ON messages (sender_user_id, date);

CREATE TABLE message_versions (               -- edit history, append-only
  message_rowid INTEGER NOT NULL,
  version_at    INTEGER NOT NULL,             -- edit_date or observed time
  text TEXT, raw BLOB,
  source_id INTEGER NOT NULL,
  PRIMARY KEY (message_rowid, version_at)
) STRICT;

CREATE TABLE message_sources (                -- provenance: which sources contained this message
  message_rowid INTEGER NOT NULL,
  source_id     INTEGER NOT NULL,
  PRIMARY KEY (message_rowid, source_id)
) STRICT, WITHOUT ROWID;

CREATE VIRTUAL TABLE messages_fts USING fts5(
  text, content='messages', content_rowid='id',
  tokenize='trigram remove_diacritics 1'
);  -- kept in sync by triggers on messages(text)

-- Media metadata. Bytes live in /data/media by sha256.
CREATE TABLE media (
  id            INTEGER PRIMARY KEY,
  tg_unique_id  TEXT UNIQUE,                  -- Telegram's stable remote.unique_id (dedupe before download)
  sha256        BLOB,                         -- set once bytes are stored
  size          INTEGER, mime TEXT, ext TEXT,
  width INTEGER, height INTEGER, duration REAL, file_name TEXT,
  state         TEXT NOT NULL,                -- pending|queued|stored|skipped_policy|too_large|purged|failed|unavailable
  stored_at     INTEGER,
  purge_after   INTEGER,                      -- computed from policy; NULL = keep forever
  pinned        INTEGER NOT NULL DEFAULT 0    -- e.g. belongs to a deleted message
) STRICT;
CREATE INDEX media_sha ON media (sha256);
CREATE INDEX media_purge ON media (purge_after) WHERE purge_after IS NOT NULL AND pinned = 0;

CREATE TABLE message_media (
  message_rowid INTEGER NOT NULL, media_id INTEGER NOT NULL,
  role TEXT NOT NULL,                         -- main|thumbnail|cover
  PRIMARY KEY (message_rowid, media_id, role)
) STRICT, WITHOUT ROWID;

-- Detection + alerting
CREATE TABLE events (                         -- everything that can show in the alert feed
  id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, at INTEGER NOT NULL,
  chat_id INTEGER,                            -- set for chat-level events
  user_id INTEGER,                            -- set for user-level events
  kind TEXT NOT NULL,                         -- chat_wiped|chat_wiped_offline|messages_deleted|history_cleared|
                                              -- account_deleted|name_changed|username_changed|...
  detail_json TEXT, alerted_at INTEGER, dismissed_at INTEGER
) STRICT;
CREATE INDEX events_chat ON events (account_id, chat_id, at) WHERE chat_id IS NOT NULL;
CREATE INDEX events_user ON events (user_id, at) WHERE user_id IS NOT NULL;

-- Config
CREATE TABLE settings (                       -- scope 0 = global, else account_id override
  scope INTEGER NOT NULL DEFAULT 0, key TEXT NOT NULL, value_json TEXT NOT NULL,
  PRIMARY KEY (scope, key)
) STRICT;
CREATE TABLE chat_policies (                  -- per-chat overrides, see §4
  account_id INTEGER NOT NULL, chat_id INTEGER NOT NULL,
  log_messages INTEGER,                       -- NULL = inherit
  media_json   TEXT,                          -- NULL = inherit
  PRIMARY KEY (account_id, chat_id)
) STRICT;

-- Every origin of data: each account's live tdlib session, and each import run.
CREATE TABLE sources (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL,                -- the account this data belongs to
  kind TEXT NOT NULL,                         -- live|tg_export_json|tg_export_html|sg2_mongo|sg1_sqlite
  label TEXT, path TEXT, fingerprint BLOB,    -- hash of the input, so re-importing is a no-op
  started_at INTEGER, finished_at INTEGER,
  stats_json TEXT, state TEXT                 -- pending|dry_run|running|done|failed|cancelled
) STRICT;
```

**Write performance:** live updates go into an in-memory queue that is written every ~100 ms in one transaction. Settings: `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout`, and `mmap_size` sized to the available RAM. Imports insert in transactions of about 5–10k rows. If the full-text index slows bulk imports down, its triggers are switched off during the import and the index is rebuilt in one pass at the end.

**Read performance:** the chat view pages through `messages_chat_time` with a cursor (`WHERE account_id=? AND chat_id=? AND (date,message_id) < (?,?) ORDER BY … LIMIT 100`), never with an offset. Search runs FTS5 `MATCH` and joins back to `messages`, filtering by chat, sender, date, media kind and deleted state. Queries shorter than 3 characters (below the trigram minimum) fall back to a `LIKE` scan limited to a single chat.

---

## 4. Media policy

Policies are resolved per chat. **A per-chat override wins over the account's chat-type default**, which wins over the global chat-type default. (Account-level overrides use `settings.scope = account_id`, so a work account can have different defaults from a personal one.) A media policy is:

```ts
type MediaPolicy = {
  download: boolean;                 // capture at all
  kinds: MediaKind[];                // photo, video, voice, video_note, animation, sticker, audio, document
  maxSizeBytes: number;              // per file; larger → state 'too_large' (metadata kept)
  retentionDays: number | null;      // null = forever; else purge bytes after N days
};
```

Defaults (all editable in Settings):

| Chat type | Log text | Download media | Retention |
|---|---|---|---|
| Private + secret | yes | all kinds, ≤ 50 MB | forever |
| Basic groups / supergroups | **off by default** (opt in per group or globally) | photos/voice only, ≤ 10 MB | 30 days |
| Channels | off by default | off | — |
| Bots | yes | photos/documents ≤ 10 MB | forever |

The Settings UI has:
- **One section per chat type**, with the policy above plus a "log messages" switch.
- **A searchable, filterable list of every group and channel** you belong to. Each row has *Inherit / Custom / Ignore*; *Custom* opens the full policy editor for that chat. This is how you pick specific groups to keep media for, e.g. "keep everything forever in Family, ignore everything in Crypto Pumps".
- **Rules that override retention** (on by default): *media of deleted messages is pinned forever*, *media in a chat with a wipe event is pinned forever*, and *media from a user whose account was deleted is pinned forever*. This is the reason to capture media quickly: once the sender deletes it, it can't be fetched again.
- **Profile photos** of private-chat partners and contacts (the current photo, small and big sizes) are always captured and kept, whatever the media policy. They are small, and they disappear the moment an account is deleted (§5.1).
- **Fetch now** on any message whose media was skipped or purged. This works as long as the message still exists on Telegram, because tdlib can still download it on request.

Flow: a message arrives → its media is matched against the chat's policy → if Telegram's `tg_unique_id` is already stored, the file is just linked (no download) → otherwise it is queued for download by *that account's* tdlib client (file IDs are specific to each account) → once downloaded it is hashed and copied into the media store, and tdlib's copy is deleted (`deleteFile`) so files aren't stored twice. A sweeper runs hourly and deletes the bytes of any media past `purge_after` that isn't pinned and isn't referenced by another message. Its information stays in the database (shown as "media not retained").

---

## 5. Deletion detection & alerts (chats, messages, accounts)

The old detector treated "a chat no longer has a last message" as "the chat was deleted", and marked messages deleted even when tdlib had only dropped them from its cache. The new detector is built on what tdlib actually reports:

1. **tdlib runs with its message database on** (`use_message_database`, `use_chat_info_database` and `use_file_database` all true). tdlib only reports deletions for messages it knows about, so this is required.
2. **A message only counts as deleted when `updateDeleteMessages` has `is_permanent = true`.** Updates with `from_cache = true` are ignored. The deletion is recorded by setting `deleted_at` (and `deleted_how`) on the message; that flag is never cleared.
3. **Chat-wipe classifier.** For each chat, signals are gathered over a short window (~5 s): a burst of permanent deletions, `updateChatLastMessage` with no last message, and `updateChatPosition` with order 0 in the main chat list. If they come together, we confirm by asking for the chat's latest message (`getChatHistory`, limit 1). If Telegram returns nothing while we have logged messages, a `chat_wiped` event is recorded, and a **🚨 alert** links to the preserved chat log.
4. **Wipes that happened while offline.** When tdlib reconnects it fetches the updates it missed, so most deletions still arrive after downtime. As a backstop, on startup and every few hours a reconcile job checks active private chats: an empty history where we have logs means `chat_wiped_offline`, reported with the time range in which it happened.
5. **Limitation:** Telegram does not say *who* deleted a chat. Deleting a chat yourself from your phone looks the same as the other person deleting it. The alert says so, and there is a "this was me" button to dismiss it.

Alert channels (configured in Settings, with a test-send button):
- **Your own Telegram bot.** You provide the token; the setup wizard finds your chat ID with the bot. Nothing is shared. One bot can serve every account, with alerts naming the account ("[Work] chat with … was wiped"), or each account can send to a different chat.
- **Generic webhook / ntfy** (optional).
- **In-app alert feed** (always on). Digests for single-message deletions can be set to instant, hourly or off; chat wipes are always instant. Logins and failed logins can be alerted too.

**Spike before building this (phase 0):** with two test accounts, record the real tdlib update stream for: delete chat for both sides (each side starting it), delete for me only, clear history, delete single messages, self-destructing and view-once media, secret-chat close, and **deleting the test account itself** (§5.1). These recordings become **replay fixtures** for the detector's automated tests.

### 5.1 Deleted accounts

When someone deletes their Telegram account, every client shows them as "Deleted Account". Their name, username, photo and bio are gone, and their messages remain under an anonymous sender. Safetygram already holds their history, so it can show who it was.

**Detection**
- **Live:** tdlib sends `updateUser` with `user.type = userTypeDeleted`, and the name fields come back empty. This is a definite signal. Blocking you, privacy settings or a hidden last-seen never produce it.
- **Backstop sweep:** Telegram doesn't always push this change straight away; tdlib often only learns it the next time it refreshes the user. So a slow, rate-limited job periodically refreshes everyone we have a private chat with, plus contacts and anyone in a chat with a user-level policy, using `getUser`/`getUserFullInfo`. It starts with the people who have been silent longest. Deletions it finds are marked `deleted_how = refresh_sweep`, and the alert gives a "deleted between X and Y" window based on when they were last seen active. Phase 0 measures how quickly the live signal actually arrives, which sets how often the sweep runs.

**Keeping the identity (a rule enforced by the merge engine)**
- A `deleted` snapshot is appended with empty identity fields, as a record of the event. **It never replaces earlier names, photos or bios.** Earlier snapshots are history and are never changed.
- How a user's name is shown: their **latest snapshot that isn't a deleted one** supplies the name, username and photo, and `users.deleted_at` adds the deleted state. Everywhere a name appears (chat list, timeline, search results, alerts) it renders as e.g. **"Alex Smith (@alexs) · 👻 deleted account"**, with the last known photo shown greyed out.
- The same rule protects normal snapshots: a name that is empty, or the literal "Deleted Account", is never recorded as someone's real name.
- Telegram never reuses user IDs, so `user_id` stays a reliable link between the deleted account and everything we logged from it.
- Before alerting, media and profile photos already queued for download are pinned, so nothing further is purged.

**Alert** (instant, same channels as chat wipes):

> 👻 **Account deleted:** Alex Smith (@alexs, +1 555…) · [Personal]
> Last active: 3 days ago · Private chat: 4,213 messages (2019–2026) · Also in: 2 groups
> → link to their profile history and chat

Who triggers alerts is configurable: **private-chat partners and contacts** (default on), **people you share a group with** (default off, since large groups contain many deleted accounts), and specific people you mark to watch.

**Re-registration hint (best effort):** if someone deletes their account and signs up again with the same phone number, Telegram gives them a new user ID. When a newly seen user's phone number matches a deleted user's last known number, the UI suggests "possibly the same person as Alex Smith (deleted 2026-03)" for you to confirm or dismiss. Phone numbers are only visible for contacts, or when the person chose to share theirs, so this rarely triggers. It is a hint only and never merges the two accounts automatically.

**Imports reveal deleted accounts too.** Telegram exports and old Safetygram databases contain the names of people who have since deleted their accounts. The merge engine joins them by `user_id`, so importing a 2021 export automatically gives names back to "Deleted Account" senders in the live log. The reverse also works: an export that shows "Deleted Account" for a known user marks them deleted (`deleted_how = imported`) with a "deleted before \<export date\>" bound. No alert is sent for historical findings; they appear in the feed as informational.

---

## 6. Import & deduplication (designed now, built in phase 5)

> **Status (2026-11-24): built** in `apps/server/src/import/` (one reader per format, a job runner in `manager.ts`), the Import page in the web UI, and `test/import.test.ts` with synthetic fixtures. Not built yet: the dry run, the CLI, the "check against live Telegram" pass, zipped HTML exports, and creating a paused account from a backup. Readers stream their input (JSON token stream, BSON documents, SQLite iterator, HTML page by page) on the main thread with chunked transactions, not in a worker thread. Records without a Telegram unique id reuse the media a message already has in the same role. HTML exports carry message ids but no chat or user ids, so chats and senders are matched by display name, with placeholders (synthetic ids outside Telegram's ranges) when nothing matches.

Every import is **attached to one account**. Where the source identifies it, the account is detected automatically: a full Telegram export's `personal_information.user_id`, or the v2 `self.id` option. Otherwise the import wizard asks. If the source's owner doesn't match the chosen account, the wizard warns before importing. Old backups can also create a *paused* account for a Telegram account you no longer log in to, so its history is still browsable.

Every importer is a small adapter that **yields normalized records** (`ChatRecord`, `UserSnapshot`, `MessageRecord`, `MediaRef` pointing to a local file). It never writes to the database itself. The shared `MergeEngine` does the writing:

**Dedup key order:**
1. **`(account_id, chat_id, message_id)`** after converting to tdlib IDs. This matches the vast majority of records:
   - Safetygram v2 (Mongo) and v1 (SQLite) already stored tdlib message and chat IDs.
   - Telegram Desktop exports: `message_id = id << 20`. The chat ID is rebuilt from `type` and `id` (`personal_chat` → user ID, `private_group` → `-id`, `*_supergroup` and `*_channel` → `-1000000000000 - id`). Senders come from `from_id` (`user123`, `channel123`).
2. **Fallback fingerprint** for records without a usable ID (HTML exports, service messages, malformed rows): `sha256(chat_id, date_seconds, sender, normalized_text, media_kind)`. It is matched within the same chat, allowing a ±1 s date difference because sources round timestamps differently.
3. **Media** deduplicates by its contents (SHA-256). It also uses Telegram's `tg_unique_id` when the source has it.

**Merge rules (data is never lost):**
- **Fill in missing fields:** if the existing row lacks something (media, raw payload, sender) and the incoming record has it, it is added.
- **Different text = an edit.** If both have text and it differs, the incoming text is added to `message_versions` with its edit date or observed date. An old backup can therefore supply the *original* text of a message that was edited later.
- **The deleted flag is sticky.** `deleted_at` keeps the earliest deletion time any source reports, and an import can never clear it. The v2 Mongo `deleted/deletedAt` flags carry over.
- **Record where each message came from:** each matched message gets a `message_sources` row, so the UI can show "seen in: live, export 2021-03, sg2-mongo".
- **Snapshots** (names, bios, photos) are merged by observed time, and their hash removes duplicates. A "Deleted Account" or empty name from any source is never stored as someone's real name (§5.1).

**Running imports:**
- From the Imports page or the CLI (`safetygram import <path> [--dry-run]`).
- The input is scanned and recognised as a Telegram JSON export, a Telegram HTML export (directory or zip), a Mongo dump (`mongodump` folder, or a live URI), or a v1 `.db` file.
- **A dry run comes first**: a report of new, duplicate, conflicting and edited messages per chat. Then you confirm.
- **Can be resumed and re-run safely:** progress is checkpointed, and the input's hash is recorded in `sources`, so importing the same backup twice is a no-op.
- Runs in a worker thread with streaming parsers (exports can be several GB of JSON). Progress is reported over SSE.
- **Optional "check against live Telegram"** after an import: imported messages that tdlib can no longer find are marked `deleted_how = missing_upstream` ("deleted before Safetygram saw it"). This is how old exports reveal deletions from before you were logging.

Format notes, to be checked against your real files at that phase:
- **v2 Mongo:** collections `messages`, `chats`, `users`, `usernamesets`, `userinfos`, `chatnamesets`, `files`, and GridFS `files.files`/`files.chunks`. Messages link to their chat with `peer` → `chats._id` → `chats.id`. Media is streamed out of GridFS into the media store. Since you ran it until 2024, the format may differ from the 2020 code, so the importer inspects fields rather than assuming them.
- **v1 SQLite:** Sequelize tables `chats`, `messages` (tdlib IDs, `type` short codes `txt/pic/stk/vid/gif/vce/aud`, `content` as JSON text), `messageedits` (→ `message_versions`), `usernamesets`, `userinfos`, `chatnamesets`.
- **Telegram Desktop JSON:** either `result.json` with `chats.list[]` (full-account export) or a single chat's file. Text can be a string or a list of formatted pieces. Media paths are relative to the export folder.

---

## 7. Web UI

- **Accounts:** an account switcher in the header ("All accounts" or a single account) that filters chats, search and the deleted feed. An Accounts page adds an account (same login flow as setup), pauses, renames or logs out accounts, and shows each one's connection state.
- **Setup wizard:** set the admin password → enter Telegram api_id/hash → log in the first account (phone → code → 2FA, or QR code login) → bot alert setup → media policy defaults.
- **Chats:** list sorted by recent activity, with badges for deleted counts and wipe events; filter by type.
- **Chat view:** virtualized timeline, jump to date, deleted messages shown inline in a distinct style, edit history in a popover, albums grouped, inline media (or a "not retained / fetch now" placeholder), reply previews.
- **Search:** across all chats, filtering by chat, sender, date range, media kind and deleted-only, with highlighted matches and click-through into the timeline.
- **Deleted:** feed of deleted messages and the wipe events timeline.
- **People:** a profile history for each user (every name, username, bio and photo over time), with a *Deleted accounts* filter showing when each was detected and how much history we hold. Deleted users show their last known name with a 👻 badge everywhere, and their chat timeline has a marker at the point the deletion was detected.
- **Imports:** upload a file or choose one from the drop folder, dry-run report, progress, history.
- **Settings:** media policies (§4), alerts, storage stats (database size, media size by chat type), backups, sessions.

---

## 8. Repository layout

```
safetygram3/
  apps/server/          Fastify + tdl + modules from §2
    src/telegram/ ingest/ store/ media/ detect/ alerts/ importers/ api/ auth/
    migrations/         plain .sql, applied in order
    test/fixtures/      recorded tdlib update streams, sample exports
  apps/web/             React + Vite
  packages/shared/      zod schemas + TS types shared by server/web
  docker/Dockerfile     multi-stage: build web + server → node:lts-slim runtime
  compose.yaml          single service; data/media/imports bind-mounted from host; 127.0.0.1:40490
  .env.example          credentials, secret, host paths, PUID/PGID, bind address
  legacy/               original code + history (reference only)
  docs/
```

Tooling: pnpm workspaces, Vitest, ESLint and Prettier, and a GitHub Actions build that publishes a multi-arch image (amd64 + arm64).

---

## 9. Phases

| # | Phase | Done when |
|---|---|---|
| 0 | **Spikes** | tdl + prebuilt tdlib logs in inside Docker. Deletion, wipe and account-deletion update streams are recorded as fixtures, including how long the deleted-account signal takes to arrive (§5). FTS5 trigram benchmarked on 20M synthetic messages: index size, search latency, bulk insert rate. |
| 1 | **Core logging** | Schema and migrations (multi-account from the start), AccountManager running one account, MergeEngine, live ingest of messages, edits, deletions, users and chats; auth plus a minimal chat list and timeline UI. |
| 2 | **Media** | Policy engine, download queue, media store, retention sweeper, per-chat policy UI, "fetch now". |
| 3 | **Detection + alerts** | Wipe classifier with replay tests, offline reconcile, deleted-account detection and sweep, bot/webhook/in-app alerts. |
| 4 | **UI completeness** | Search, deleted feed, people history, settings, setup wizard, storage stats. |
| 5 | **Importers** ✅ | v2 Mongo → Telegram JSON export → v1 SQLite → Telegram HTML export, each with dry runs and dedup tests built from overlapping sample data. |
| 6 | **Hardening** | Backups, health checks, metrics, multi-arch image, docs. |

## 10. Open questions

1. Is QR-code login wanted in addition to phone/code login?
2. Should groups be logged (text only) by default, or only when you opt in per group? The current plan is opt-in.
3. Is there a size limit for media storage, e.g. "cap at 500 GB, purge the oldest group media first"?
