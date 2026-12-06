# Safetygram 3

A self-hosted archive for Telegram accounts. Safetygram signs in as a linked device (through tdlib) and logs messages as they arrive. Deleted messages, edited messages, wiped chats and deleted accounts stay readable in a web UI.

Thanks to Konrad for the original idea and design for SafetyGram.

![A chat in Safetygram: a photo, an edited message (yellow), a deleted message (red), and calls](docs/screenshots/chat.png)

## Features

**Archive and browse**
- **Live logging** of selected chats, groups and channels, for **multiple Telegram accounts**.
- **Telegram-style chat view** with photos, videos, voice notes, files, stickers, polls, locations, rich messages and replies. Photos open in a viewer with a download button.
- **Call logging:** caller, outcome (answered, missed, declined or busy) and duration, including group calls and video chats.
- **Full-text search** of all logged, deleted and edited messages. Search within one chat, jump to a date, or filter a group to one person's messages.
- **Media page:** saved photos, videos and GIFs from all chats in one scrolling grid, newest first, under a heading for each day. Show or hide photos, videos and GIFs, limit it to private chats, hide media you sent, or go to a day. Videos and GIFs show a still in the grid and play when opened.
- **Chat list** filterable by people, groups, channels or wiped chats. Back and Forward return to the previous position.

**Deletion and edit tracking**
- **Deleted messages** are kept and marked in red with the deletion time. They are also listed on the **Deleted** page.
- **Edit history:** edited messages are marked yellow. Click one to see all earlier versions with dates, including replaced photos.
- **Wiped chats** ("delete for both sides") are detected live, and also when the wipe happened while Safetygram was offline. The messages stay readable.
- **Deleted accounts** keep their last known name, username, phone number and photo instead of showing "Deleted Account".

**People and chats**
- **People page** with tabs for all people, private chats (with each chat's message count) and deleted accounts. Sortable by recent activity, message count or name.
- **Person page** with shared chats and profile history: names, usernames, phone numbers, bios and **profile photo changes**, with dates. For a private chat, the page also shows **private chat stats**: who sent more messages, who starts conversations, typical reply times, the busiest day, and charts of messages per month, by time of day and by day of the week.
- **Stats page** with charts for the whole archive: messages per month, a day-and-hour grid of when messages are sent, kinds of chats and messages, the busiest groups and saved media. A separate section covers **private chats**: your messages and theirs, the private chats with the most messages, new private chats per year and calls.
- **Group and channel info pages** with message, deletion and edit stats, messages per year, **name and icon history** (including who changed them) and members with message counts.
- **Clean-up tools:**
  - merge a person recorded more than once, or two copies of a chat;
  - rename chats and people;
  - match deleted accounts to their old names;
  - clear imported data.

**Alerts**
- **Where they go:** a Telegram bot, an ntfy topic or a webhook.
- **What they cover:** wiped chats, deleted messages (instantly or as an hourly summary), deleted accounts, and name or username changes.

**Media and storage**
- **Media rules** configurable by chat type and overridable per chat:
  - which kinds of media to save;
  - a size cap;
  - how long to keep media.

  Media from deleted messages, wiped chats and deleted accounts is kept forever.
- **Single-copy media store:** if the same media is seen in multiple chats, only one copy is kept on disk.
- **Tools:**
  - repair attachments whose files went missing;
  - **find and delete unused media** records and files;
  - **permanently delete a chat** and its media, protected by your password.

**Importing:** Telegram Desktop exports (JSON and HTML) and older Safetygram backups (v1 SQLite, v2 MongoDB). Messages already logged are merged instead of duplicated.

**Themes:** **Memphis** (bold outlines and bright colours) and **Classic** (grey and blue). Both have light and dark modes and work on phones.

## Screenshots

Screenshots are from the [demo archive](demo/README.md). All people in them are made up. Regenerate them with `pnpm demo:screenshots`.

| | |
|---|---|
| ![Overview: counts of messages, chats, deleted messages and chats, people, deleted accounts and media, and recent alerts](docs/screenshots/overview.png) | ![Stats page: totals, messages per month, a day-and-hour grid, kinds of chats and messages, and private chat charts](docs/screenshots/stats.png) |
| **Overview:** logged totals and recent alerts | **Stats:** charts for the whole archive and for private chats |
| ![Group info page: stats, timeline, name and icon history, members](docs/screenshots/group-info.png) | ![A person's page: their chats, private chat stats and charts, and profile history with photos](docs/screenshots/person.png) |
| **Group info:** stats, timeline, name and icon history, members | **Person:** chats, private chat stats and profile history |
| ![People page on the Private chats tab, sorted by most messages](docs/screenshots/people.png) | ![Edit history popup showing the original text and the edit, with dates](docs/screenshots/edit-history.png) |
| **People:** private chats, sorted by message count | **Edit history:** all versions of an edited message |
| ![Deleted messages page](docs/screenshots/deleted.png) | ![Alerts page](docs/screenshots/alerts.png) |
| **Deleted messages:** newest deletions first | **Alerts:** wiped chats, deleted accounts, name changes |
| ![Search results, including a deleted message](docs/screenshots/search.png) | ![Media page: a grid of photos, videos and GIFs under headings for Today, Yesterday and earlier days, with type, chat and sender filters](docs/screenshots/media.png) |
| **Search:** includes deleted and edited messages | **Media:** saved photos, videos and GIFs from all chats, by day |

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

To update, run `./update.sh`. It stops the container, pulls the latest code, then rebuilds and starts it. Database changes are applied on start.

### Reaching it from other machines

Put a reverse proxy with TLS in front of it, then in `.env`:

- `SAFETYGRAM_ALLOWED_HOSTS=safetygram.example.com`: the host name used to open Safetygram. Unknown host names are refused, which blocks DNS rebinding attacks from malicious web pages. `localhost`, IP addresses and the public URL under **Settings → Alerts** are always allowed.
- `SAFETYGRAM_TRUST_PROXY=172.16.0.0/12` (the proxy's address or network, a hop count, or `true`): lets the proxy pass on the client's address, so the login throttle sees each client's address. Leave it unset if clients connect directly; otherwise clients can fake their address.

### Where data lives

| Host path (`.env`)       | In container  | Contents |
|--------------------------|---------------|----------|
| `SAFETYGRAM_DATA_DIR`    | `/data`       | `safetygram.db` (SQLite), `tdlib/<account>/` sessions. **Must be a local filesystem.** |
| `SAFETYGRAM_MEDIA_DIR`   | `/data/media` | Media files, content-addressed (`ab/cd/<sha256>.<ext>`). Can sit on a different disk or a NAS share. |
| `SAFETYGRAM_IMPORTS_DIR` | `/imports`    | Read-only drop folder for backups to import (see [Importing backups](#importing-backups)). |

**Back up `SAFETYGRAM_SECRET`** with your data. It encrypts the tdlib sessions. Without it, accounts must sign in to Telegram again. The archive is readable without it.

To back up a running instance, run `sqlite3 data/safetygram.db ".backup backup.db"` and copy the media folder.

### Alerts

Under **Settings → Alerts** you can send alerts to:

- a **Telegram bot**: create one with @BotFather, message it, then click "Find my chat"
- an **ntfy** topic
- a **webhook**

Wiped chats always send an alert immediately. Deleted messages send an alert immediately, as an hourly summary, or not at all. Deleted-account alerts cover chat partners and contacts by default, and group members for groups where it is turned on.

### Importing backups

Put each backup in its own folder in `SAFETYGRAM_IMPORTS_DIR` (mounted read-only at `/imports`), then open **Import** in the web UI. Backups are detected automatically. Pick the account the backup belongs to and start the import. Imports run in the background with live progress and can be cancelled. An import that stops part-way (cancelled, or the container restarted) resumes from its last checkpoint.

| Format | What to copy in |
|---|---|
| Telegram Desktop, JSON | The export folder with `result.json` (full-account export or a single chat) plus its `photos/`, `files/`, ... folders. |
| Telegram Desktop, HTML | The export folder with `export_results.html` and `chats/chat_*/messages*.html`, or a single chat's folder with `messages.html`. |
| Safetygram v1 (SQLite) | A folder with the `.db` file and its `thumbnails/` folder. |
| Safetygram v2 (MongoDB) | A `mongodump` output folder (`<db>/messages.bson` etc., `.bson.gz` works too). Alternatively use **From MongoDB…** and give a `mongodb://` URI of a running instance. |

Imports do not change the original files. Messages already logged (live or from another backup) are matched by Telegram ID, so overlapping backups are merged instead of duplicated, and importing the same backup again changes nothing. Text that differs from the logged text is added to the message's edit history, so an old backup can add the original text of a message that was edited later. Messages marked deleted in a Safetygram backup stay deleted ("deleted (from backup)"). Media in a backup is copied into the media store and kept regardless of media rules. Deleted accounts found in a backup are logged without sending alerts.

Limitations:

- **HTML exports** have no chat or user IDs. Chats and senders are matched to known chats and people by display name (import the JSON export first if you have both). Unmatched chats and senders get a placeholder chat or person. Your own messages are recognized by your account's name, so sign the account in first.
- **Exports** without `date_unixtime` (very old Telegram Desktop versions) and HTML dates without a UTC offset are read as the server's local time.
- **Telegram Desktop exports** do not contain deleted messages or edit history, only the latest text and an edit time.
- **Safetygram v1** logged only private chats. It did not store photos, only cached stickers in `thumbnails/`.
- **Safetygram v2 dumps**: GridFS media is extracted into `SAFETYGRAM_DATA_DIR/import-tmp` during the import, so you need free space roughly the size of `files.chunks.bson`.

#### Turning a raw MongoDB data directory into a dump

If you only have the old `mongod` data folder (for example the v2 `mongo` volume), start a temporary MongoDB on a copy of it and run `mongodump`:

```sh
cp -a /path/to/old/mongo-data /tmp/sg2-data         # work on a copy
docker run -d --name sg2-mongo -v /tmp/sg2-data:/data/db mongo:4.4
docker exec sg2-mongo mongodump --db safetygram --gzip --out /dump
docker cp sg2-mongo:/dump ./imports/safetygram-v2    # → imports/safetygram-v2/safetygram/*.bson.gz
docker rm -f sg2-mongo
```

Use the MongoDB version the data was written with, or the next major version (Safetygram v2 used `mongo:latest`, so 4.x for data from 2020). If `mongod` refuses to start, check its log for the feature-compatibility version and try a different image tag.

### Media

Each chat type (private, bot, group, channel) has its own rules: whether to log messages, which media types to save, a size cap, and how long to keep media. Each chat can override these rules from its settings button. By default, private chats keep all media, groups keep only photos and voice notes (for 30 days), and channels keep no media. Media from deleted messages, wiped chats and deleted accounts is kept forever by default.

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
- Stats page with charts, and stats for each private chat
- Media page: all saved photos, videos and GIFs, by day
- Permanently deleting a chat, password-protected
- Web UI with Memphis and Classic themes, alerts, multiple accounts
- On-demand history backfill per chat
- Importers for Telegram Desktop exports (JSON and HTML), Safetygram v2 (MongoDB dump or live URI) and v1 (SQLite), with deduplication, resume and progress
- A demo archive of made-up data for screenshots and tests (`pnpm demo`)

Planned: an optional check of imported history against live Telegram (marking messages deleted before logging began), import dry runs and a CLI.

## License

[GNU General Public License v3.0](LICENSE) or (at your option) any later version. The recovered Safetygram 2 code in `legacy/` keeps its own Apache 2.0 license.
