# Demo archive

A ready-made Safetygram archive full of made-up data, for screenshots, trying the UI and tests. All people, chats and messages in it are made up.

It holds:
- **Chats:** 15 private chats, 4 groups and a channel.
- **Featured chat:** a conversation with Maya that has a photo, an edited message, a deleted message, an outgoing call and a missed video call.
- **A group with history:** "Weekend Hikers" goes back about two years, with renames, icon changes, photos, edits and deleted messages.
- **Photos, videos and GIFs** in the private chats and the Family group over the last month, for the Media page.
- **A deleted account:** its chat was wiped, but its name and messages are kept.
- **Alerts and name history.**

| Path | What it is |
|---|---|
| `snapshot/` | The archive itself: `safetygram.db` and its `media/` folder. Committed, so nothing needs generating. |
| `seed.ts` | Rebuilds `snapshot/` from scratch. Dates are relative to when it runs. Its pictures are drawn as SVG and saved as PNG by headless Chrome or Edge, because the app serves SVG files only as downloads. Its videos and GIFs are canvas animations recorded as WebM in the same browser. |
| `browser.ts` | Finds Chrome or Edge, and turns SVG into PNG for `seed.ts`. |
| `start.ts` | Runs the server on a temporary copy of the snapshot, so the snapshot is not changed. Telegram stays off. |
| `screenshots.ts` | Takes the README screenshots in headless Chrome or Edge and writes them to `docs/screenshots/`. |

```sh
pnpm demo                 # http://127.0.0.1:40999, password: demo-password (Ctrl+C stops it and deletes the copy)
pnpm demo -- --port 41000 --keep   # another port; keep the copy afterwards
pnpm demo:screenshots     # all screenshots (or: node demo/screenshots.ts chat,people)
pnpm demo:seed            # regenerate the snapshot (then commit it)
```

The web UI is served from `apps/web/dist`, so run `pnpm build` first if you changed it (`demo:screenshots` builds it when it is missing). `demo:seed` and `demo:screenshots` both need Chrome or Edge. If no browser is found, set `SAFETYGRAM_BROWSER` to the Chrome or Edge executable.

Server tests can use it through `demoDb()` in `apps/server/test/helpers.ts`, which opens a private copy with any newer migrations applied. `test/demo.test.ts` checks that the snapshot still opens and has what the screenshots rely on.

**Regenerate it when** a migration changes how data is stored in a way the snapshot doesn't pick up, when you add a feature the screenshots should show, or when its dates look stale.
