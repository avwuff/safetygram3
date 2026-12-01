# Safetygram 3

A self-hosted archive for your Telegram account. Safetygram signs in like Telegram Desktop does (through tdlib) and:

- **Logs every conversation continuously** and gives you a web UI to browse and search it, including edits (all versions are kept) and media.
- **Never forgets deleted messages.** When a message, or a whole chat, is deleted on Telegram, Safetygram marks it as deleted but keeps it readable.
- **Alerts you when a chat is deleted** ("delete for both sides"), including chats wiped while Safetygram was offline.
- **Alerts you when someone deletes their Telegram account.** Their last known name, username and phone number are kept, so you don't just see "Deleted Account".
- Supports **multiple Telegram accounts**, with media rules per chat type and per chat.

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
```

Layout:

- `apps/server`: Fastify API, tdlib client, ingestion/merge engine, detectors, media store. SQL migrations are in `apps/server/migrations`.
- `apps/web`: React 19 + Vite + Tailwind UI.
- `packages/shared`: settings schemas and API types shared by both.

## Status

Done:

- Live logging, edit history and deletion tracking
- Chat-wipe detection, live and offline
- Deleted-account detection and alerts
- Media policies and retention
- Full-text search
- Web UI, alerts, multiple accounts
- On-demand history backfill per chat
- Importers for Telegram Desktop exports (JSON and HTML), Safetygram v2 (MongoDB dump or live URI) and v1 (SQLite), with deduplication, resume and progress

Planned: an optional check of imported history against live Telegram (marking messages deleted before logging began), import dry runs and a CLI.
