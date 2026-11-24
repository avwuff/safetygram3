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

### Where data lives

| Host path (`.env`)       | In container  | Contents |
|--------------------------|---------------|----------|
| `SAFETYGRAM_DATA_DIR`    | `/data`       | `safetygram.db` (SQLite), `tdlib/<account>/` sessions. **Must be a local filesystem.** |
| `SAFETYGRAM_MEDIA_DIR`   | `/data/media` | Media files, content-addressed (`ab/cd/<sha256>.<ext>`). Can sit on a different disk or a NAS share. |
| `SAFETYGRAM_IMPORTS_DIR` | `/imports`    | Read-only drop folder for backups to import (coming later). |

**Back up `SAFETYGRAM_SECRET`** with your data. It encrypts the tdlib sessions; without it you'd have to sign in to Telegram again. The archive itself stays readable without it.

To back up a running instance, run `sqlite3 data/safetygram.db ".backup backup.db"` and copy the media folder.

### Alerts

Under **Settings → Alerts** you can send alerts to:

- a **Telegram bot**: create one with @BotFather, message it, then click "Find my chat"
- an **ntfy** topic
- a **webhook**

Deleted chats always alert immediately. Single deleted messages alert immediately, as an hourly summary, or not at all. Deleted accounts alert for chat partners and contacts by default, and for group members per group if you opt in.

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

Planned: importers for Telegram Desktop exports (JSON/HTML), Safetygram v2 (MongoDB) and v1 (SQLite). They will deduplicate against what's already logged.
