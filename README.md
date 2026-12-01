# Safetygram 3

A self-hosted archive for your Telegram account. Safetygram signs in like Telegram Desktop does (through tdlib), logs everything as it happens, and never forgets: deleted messages, edited-away text, wiped chats and deleted accounts all stay readable in a web UI.

![A chat in Safetygram: a photo, an edited message (yellow), a deleted message (red), and calls](docs/screenshots/chat.png)

## Features

**Archive and browse**
- **Continuous logging** of every chat, group and channel you choose, for **several Telegram accounts** at once.
- **A chat view like Telegram's.** It shows photos, videos, voice notes, files, stickers, polls, locations, rich messages and replies. Photos open in a viewer with a download button.
- **Calls are logged:** who called, whether it was answered, missed, declined or busy, and how long it lasted. Group calls and video chats are logged too.
- **Full-text search** across everything, including deleted messages and text that was later edited away. You can also search inside one chat, jump to a date, and filter a group down to one person's messages.
- **Chat list** filtered by people, groups or channels, or by chats that were wiped on Telegram. Back and Forward return you to where you were.

**Never lose anything**
- **Deleted messages stay**, marked in red with when they were deleted. They are also collected on their own **Deleted** page.
- **Every edit is kept.** Edited messages turn yellow, and a click shows each earlier version with its date, including a photo the edit replaced.
- **Wiped chats** ("delete for both sides") are detected live, and also when the wipe happened while Safetygram was offline. The messages remain readable.
- **Deleted accounts** keep their last known name, username, phone number and photo, so you don't just see "Deleted Account".

**People and chats**
- **People page.** It lists everyone, people you have private chats with (counting each private chat's messages), or deleted accounts. Sort by recent activity, message count or name.
- **Person page.** It shows every chat you share with someone, and their profile history: names, usernames, phone numbers, bios and **profile photo changes**, each with dates.
- **Group and channel info pages.** These show message, deletion and edit stats, a timeline with messages per year, the **name and icon history** with who changed them, and every member seen with their message count.
- **Clean-up tools:**
  - merge a person recorded more than once, or two copies of a chat;
  - rename chats and people;
  - match deleted accounts to their old names;
  - clear imported data.

**Alerts**
- **Where they go:** a Telegram bot, an ntfy topic or a webhook.
- **What they cover:** wiped chats, deleted messages (instantly or as an hourly summary), deleted accounts, and name or username changes.

**Media and storage**
- **Media rules per chat type**, which any single chat can override:
  - which kinds of media to save;
  - a size cap;
  - how long to keep media.

  Media from deleted messages, wiped chats and deleted accounts is kept forever.
- **Content-addressed media store.** The same file seen in many chats is stored once.
- **Tools:**
  - repair attachments whose files went missing;
  - **find unused media** (records and files nothing uses any more) and delete it;
  - **permanently delete a chat** and its media, protected by your password.

**Importing:** Telegram Desktop exports (JSON and HTML) and older Safetygram backups (v1 SQLite, v2 MongoDB). Imports merge with what's already logged instead of creating duplicates.

**Looks:** two themes, a bold **Memphis** look and a quieter **Classic** one. Both have light and dark modes and work on phones.

## Screenshots

These come from the [demo archive](demo/README.md), so every person in them is made up. Regenerate them with `pnpm demo:screenshots`.

| | |
|---|---|
| ![Overview: counts of messages, chats, deleted messages and chats, people, deleted accounts and media, and recent alerts](docs/screenshots/overview.png) | ![Edit history popup showing the original text and the edit, with dates](docs/screenshots/edit-history.png) |
| **Overview:** what's logged, and recent alerts | **Edit history:** every version of an edited message |
| ![Group info page: stats, timeline, name and icon history, members](docs/screenshots/group-info.png) | ![A person's page: their chats and profile history with photos](docs/screenshots/person.png) |
| **Group info:** stats, timeline, name and icon history, members | **Person:** chats and profile history |
| ![People page on the Private chats tab, sorted by most messages](docs/screenshots/people.png) | ![Deleted messages page](docs/screenshots/deleted.png) |
| **People:** private chats, sorted by message count | **Deleted messages:** newest deletions first |
| ![Alerts page](docs/screenshots/alerts.png) | ![Search results, including a deleted message](docs/screenshots/search.png) |
| **Alerts:** wiped chats, deleted accounts, name changes | **Search:** finds deleted and edited-away text too |

The screenshots above use the Memphis theme in dark mode. Here is the same chat in the Classic theme, in light mode:

![The same chat in the Classic theme, light mode](docs/screenshots/chat-classic.png)

The design is in [docs/PLAN.md](docs/PLAN.md).

## Quick start (Docker)

```sh
cp .env.example .env
# edit .env: TG_API_ID / TG_API_HASH from https://my.telegram.org,
#            SAFETYGRAM_SECRET=$(openssl rand -hex 32), PUID/PGID = `id -u` / `id -g`
docker compose up -d --build
```

Open <http://127.0.0.1:40490>, choose an admin password, then go to **Accounts → Add account** and sign in with your phone number (or a QR code).

### Reaching it from other machines

Put a reverse proxy with TLS in front of it, then in `.env`:

- `SAFETYGRAM_ALLOWED_HOSTS=safetygram.example.com`: the name you open it at. Safetygram refuses host names it doesn't know (so a malicious web page can't reach it through DNS rebinding). `localhost`, IP addresses and the public URL under **Settings → Alerts** always work.
- `SAFETYGRAM_TRUST_PROXY=172.16.0.0/12` (the proxy's address or network, a hop count, or `true`): lets the proxy pass on the client's address, so the login throttle sees real clients. Leave it unset if clients connect directly, or anyone could fake their address.

### Where data lives

| Host path (`.env`)       | In container  | Contents |
|--------------------------|---------------|----------|
| `SAFETYGRAM_DATA_DIR`    | `/data`       | `safetygram.db` (SQLite), `tdlib/<account>/` sessions. **Must be a local filesystem.** |
| `SAFETYGRAM_MEDIA_DIR`   | `/data/media` | Media files, content-addressed (`ab/cd/<sha256>.<ext>`). Can sit on a different disk or a NAS share. |
| `SAFETYGRAM_IMPORTS_DIR` | `/imports`    | Read-only drop folder for backups to import (see [Importing backups](#importing-backups)). |

**Back up `SAFETYGRAM_SECRET`** with your data. It encrypts the tdlib sessions; without it you'd have to sign in to Telegram again. The archive itself stays readable without it.

To back up a running instance, run `sqlite3 data/safetygram.db ".backup backup.db"` and copy the media folder.

### Alerts

Under **Settings → Alerts** you can send alerts to:

- a **Telegram bot**: create one with @BotFather, message it, then click "Find my chat"
- an **ntfy** topic
- a **webhook**

Deleted chats always alert immediately. Single deleted messages alert immediately, as an hourly summary, or not at all. Deleted accounts alert for chat partners and contacts by default, and for group members per group if you opt in.

### Importing backups

Put each backup in its own folder inside `SAFETYGRAM_IMPORTS_DIR` (mounted read-only at `/imports`), then open **Import** in the web UI. Backups are detected automatically. Pick the account they belong to and start the import. Each import runs in the background with live progress, and you can cancel it. If it stops part-way (cancelled, or the container restarted) it resumes from its last checkpoint.

| Format | What to copy in |
|---|---|
| Telegram Desktop, JSON | The export folder with `result.json` (full-account export or a single chat) plus its `photos/`, `files/`, ... folders. |
| Telegram Desktop, HTML | The export folder with `export_results.html` and `chats/chat_*/messages*.html`, or a single chat's folder with `messages.html`. |
| Safetygram v1 (SQLite) | A folder with the `.db` file and its `thumbnails/` folder. |
| Safetygram v2 (MongoDB) | A `mongodump` output folder (`<db>/messages.bson` etc., `.bson.gz` works too). Alternatively use **From MongoDB…** and give a `mongodb://` URI of a running instance. |

Importing never changes the originals. Messages already logged (live or from another backup) are matched by Telegram id, so overlapping backups merge instead of duplicating, and importing the same backup again is a no-op. Text that differs from what's logged becomes an edit in the message's history, so an old backup can supply the original text of a message that was edited later. Messages a Safetygram backup marked deleted stay deleted ("deleted (from backup)"). Media found in a backup is copied into the media store and kept regardless of media policy. Deleted accounts seen in a backup are recorded without sending alerts.

Limitations:

- **HTML exports** have no chat or user ids. Chats and senders are matched to what's already known by display name (import the JSON export first if you have both). Anything unmatched gets a placeholder chat or person. Your own messages are recognized by your account's name, so sign the account in first.
- **Exports** without `date_unixtime` (very old Telegram Desktop versions) and HTML dates without a UTC offset are read as the server's local time.
- **Telegram Desktop exports** don't contain deleted messages or edit history, only the latest text and an edit time.
- **Safetygram v1** only logged private chats. Its photos were never stored, only cached stickers in `thumbnails/`.
- **Safetygram v2 dumps**: GridFS media is extracted into `SAFETYGRAM_DATA_DIR/import-tmp` during the import, so you need free space roughly the size of `files.chunks.bson`.

#### Turning a raw MongoDB data directory into a dump

If you only have the old `mongod` data folder (for example the v2 `mongo` volume), start a throwaway MongoDB on a copy of it and run `mongodump`:

```sh
cp -a /path/to/old/mongo-data /tmp/sg2-data         # work on a copy
docker run -d --name sg2-mongo -v /tmp/sg2-data:/data/db mongo:4.4
docker exec sg2-mongo mongodump --db safetygram --gzip --out /dump
docker cp sg2-mongo:/dump ./imports/safetygram-v2    # → imports/safetygram-v2/safetygram/*.bson.gz
docker rm -f sg2-mongo
```

Use the MongoDB version the data was written with, or the next major version (Safetygram v2 used `mongo:latest`, so 4.x for data from 2020). If `mongod` refuses to start, check its log for the feature-compatibility version and try a different image tag.

### Media

Each chat type (private, secret, bot, group, channel) has its own rules: whether to log messages at all, which media types to save, a size cap, and how long to keep media. Any chat can override these from its settings button. The defaults keep everything from private chats, only photos and voice notes from groups (for 30 days), and nothing from channels. Media from deleted messages, wiped chats and deleted accounts is kept forever by default.

## Development

Requirements: Node 24+, pnpm 10.

```sh
pnpm install
cp .env.example .env            # the server reads ../../.env in dev
pnpm dev:server                 # API on http://127.0.0.1:40490 (node --watch, TypeScript run directly)
pnpm dev:web                    # UI on http://127.0.0.1:5173, proxies /api and /media
pnpm test                       # server test suite (vitest)
pnpm typecheck
pnpm demo                       # the UI on a copy of the made-up demo archive (see demo/README.md)
```

Layout:

- `apps/server`: Fastify API, tdlib client, ingestion/merge engine, detectors, media store. SQL migrations are in `apps/server/migrations`.
- `apps/web`: React 19 + Vite + Tailwind UI.
- `packages/shared`: settings schemas and API types shared by both.
- `demo`: the demo archive (made-up data), with scripts to run it and take the README screenshots.

## Status

Done:

- Live logging, edit history (text and replaced media) and deletion tracking
- Chat-wipe detection, live and offline
- Deleted-account detection and alerts
- Calls: initiator, outcome and duration, live and from imports
- Profile and group photo history
- Media policies and retention, media repair, unused-media clean-up
- Full-text search
- People, person and group/channel info pages; merging people and chats
- Permanently deleting a chat, password-protected
- Web UI with Memphis and Classic themes, alerts, multiple accounts
- On-demand history backfill per chat
- Importers for Telegram Desktop exports (JSON and HTML), Safetygram v2 (MongoDB dump or live URI) and v1 (SQLite), with deduplication, resume and progress
- A demo archive of made-up data for screenshots and tests (`pnpm demo`)

Planned: an optional check of imported history against live Telegram (marking messages deleted before logging began), import dry runs and a CLI.
