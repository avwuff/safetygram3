import fs from 'node:fs'
import path from 'node:path'
import type { MediaRepairOneDTO, MediaRepairStep } from '@safetygram/shared'
import type { DB } from '../db/db.ts'
import { chatDirs, pages, parseHtmlPage } from '../import/tghtml.ts'
import { convertExportMessage, locate } from '../import/tgjson.ts'
import { selectJson } from '../import/jsonstream.ts'
import type { Directory } from '../directory.ts'
import { errMessage, tdToServerMessageId, timeShift } from '../util.ts'
import { foldStoredMedia } from './repair.ts'
import type { MediaService } from './service.ts'
import type { MediaStore } from './store.ts'

interface Media {
  id: number
  kind: string
  state: string
  sha256: Buffer | null
  ext: string | null
  size: number | null
  file_name: string | null
  tg_unique_id: string | null
  error: string | null
}

interface Msg {
  id: number
  account_id: number
  chat_id: number
  message_id: number | null
  date: number
  sender_user_id: number | null
  kind: string
}

/** A file found in a backup for the message. */
interface Found {
  path: string | null
  /** What the backup gives for the file when there is none ("File not included…", a path that isn't there). */
  note: string
}

export class NotLinkedError extends Error {}

/**
 * Find the file of one attachment that isn't shown, wherever this archive
 * may still have it, and say what was looked at. In order: the media folder;
 * another attachment of the same message; other copies of the message (in
 * chats merged into this one, or copies left by other imports); the same file
 * (name and size) elsewhere; and the backups the message came from, read
 * again from the imports folder.
 */
export class MediaLocator {
  private readonly db: DB
  private readonly store: MediaStore
  private readonly media: MediaService
  private readonly dir: Directory
  private readonly importsDir: string

  constructor(opts: { db: DB; store: MediaStore; media: MediaService; dir: Directory; importsDir: string }) {
    this.db = opts.db
    this.store = opts.store
    this.media = opts.media
    this.dir = opts.dir
    this.importsDir = opts.importsDir
  }

  async repair(mediaId: number, rowid: number): Promise<MediaRepairOneDTO> {
    const steps: MediaRepairStep[] = []
    const done = (how: string): MediaRepairOneDTO => ({ fixed: true, summary: how, steps })
    const m = this.mediaRow(mediaId)
    const link = this.db.prepare('SELECT role FROM message_media WHERE message_rowid = ? AND media_id = ?').get(rowid, mediaId) as { role: string } | undefined
    const msg = this.db.prepare('SELECT id, account_id, chat_id, message_id, date, sender_user_id, kind FROM messages WHERE id = ?').get(rowid) as Msg | undefined
    if (!m || !link || !msg) throw new NotLinkedError('That attachment is not on that message')
    const role = link.role

    // 1. The media folder.
    if (m.state === 'stored' && m.sha256 && m.ext && this.store.exists(m.sha256, m.ext)) {
      steps.push({ check: 'Media folder', result: 'The file is saved. Reload the chat to see it.', ok: true })
      return done('Already saved')
    }
    if (m.sha256 && m.ext && this.store.exists(m.sha256, m.ext)) {
      this.db.prepare("UPDATE media SET state = 'stored', error = NULL WHERE id = ?").run(mediaId)
      steps.push({ check: 'Media folder', result: 'The file was in the media folder but not marked as saved. Fixed.', ok: true })
      return done('Found in the media folder')
    }
    steps.push({ check: 'Media folder', result: m.sha256 ? 'The file is missing from the media folder.' : 'No file was saved for this attachment.' })

    // 2. Another attachment of the same message with the file.
    const sibling = this.storedOn(rowid, role, mediaId)
    if (sibling && this.fold(mediaId, sibling, rowid)) {
      steps.push({ check: 'This message', result: 'Another copy of this attachment on the same message has the file. Fixed.', ok: true })
      return done('Found on the same message')
    }
    steps.push({ check: 'This message', result: 'No other copy of this attachment on the message has the file.' })

    // 3. Other copies of the message.
    const twins = this.twins(msg)
    for (const t of twins) {
      const s = this.storedOn(t.id, role, null)
      if (s && this.fold(mediaId, s, null)) {
        steps.push({ check: 'Other copies of this message', result: `The copy in “${this.dir.chatTitle(t.account_id, t.chat_id)}” has the file. Fixed.`, ok: true })
        return done('Found in another copy of the message')
      }
    }
    steps.push({
      check: 'Other copies of this message',
      result: twins.length
        ? `${twins.length} other cop${twins.length === 1 ? 'y' : 'ies'} (in ${[...new Set(twins.map((t) => `“${this.dir.chatTitle(t.account_id, t.chat_id)}”`))].join(', ')}), none with the file.`
        : 'There is no other copy of this message in the archive.',
    })

    // 4. The same file elsewhere (by name and size).
    if (m.file_name) {
      const same = this.db
        .prepare(
          `SELECT id FROM media WHERE id <> ? AND kind = ? AND file_name = ? AND state = 'stored' AND sha256 IS NOT NULL AND ext IS NOT NULL
             AND (? IS NULL OR size = ?) ORDER BY id`,
        )
        .all(mediaId, m.kind, m.file_name, m.size, m.size) as { id: number }[]
      if ((same.length === 1 || (same.length > 1 && m.size !== null)) && this.fold(mediaId, same[0]!.id, null)) {
        steps.push({ check: 'Same file elsewhere', result: `A saved file with the same name${m.size ? ' and size' : ''} (“${m.file_name}”) was found. Fixed.`, ok: true })
        return done('Found the same file elsewhere')
      }
      steps.push({
        check: 'Same file elsewhere',
        result: same.length > 1 ? `Several saved files are named “${m.file_name}” and the size is unknown, so no file was picked.` : `No saved file is named “${m.file_name}”${m.size ? ' with that size' : ''}.`,
      })
    }

    // 5. The backups it came from, read again.
    const rows = [msg, ...twins]
    const sources = this.db
      .prepare(
        `SELECT DISTINCT s.id, s.kind, s.label, s.path, ms.message_rowid AS rowid FROM message_sources ms JOIN sources s ON s.id = ms.source_id
         WHERE ms.message_rowid IN (SELECT value FROM json_each(?)) ORDER BY s.id`,
      )
      .all(JSON.stringify(rows.map((r) => r.id))) as { id: number; kind: string; label: string | null; path: string | null; rowid: number }[]
    for (const s of sources) {
      const name = `Backup “${s.label ?? s.path ?? `#${s.id}`}”`
      if (s.kind === 'live') continue
      if (s.kind !== 'tg_export_html' && s.kind !== 'tg_export_json') {
        steps.push({ check: name, result: 'Files from this backup type can only be restored by importing the backup again.' })
        continue
      }
      const at = s.path ? path.resolve(this.importsDir, s.path) : null
      if (!at || !fs.existsSync(at)) {
        steps.push({ check: name, result: `The backup is no longer in the imports folder${s.path ? ` (${s.path})` : ''}.` })
        continue
      }
      const row = rows.find((r) => r.id === s.rowid) ?? msg
      let found: Found | null
      try {
        found = s.kind === 'tg_export_html' ? await this.inHtml(at, row, role) : await this.inJson(at, row, role)
      } catch (e) {
        steps.push({ check: name, result: `Could not be read: ${errMessage(e)}` })
        continue
      }
      if (!found) {
        steps.push({ check: name, result: 'This message is not in the backup.' })
        continue
      }
      if (!found.path) {
        steps.push({ check: name, result: found.note })
        continue
      }
      try {
        await this.media.storeImported(mediaId, found.path)
      } catch (e) {
        steps.push({ check: name, result: `The file is there (${path.relative(at, found.path)}) but could not be copied: ${errMessage(e)}` })
        continue
      }
      steps.push({ check: name, result: `Copied the file from the backup (${path.relative(at, found.path)}). Fixed.`, ok: true })
      return done('Copied from the backup')
    }
    if (!sources.some((s) => s.kind !== 'live')) steps.push({ check: 'Backups', result: 'This message came only from live logging, not from a backup.' })

    // 6. Telegram.
    const onTelegram = (this.db.prepare('SELECT count(*) AS n FROM media_tg WHERE media_id = ?').get(mediaId) as { n: number }).n > 0
    steps.push({
      check: 'Telegram',
      result: onTelegram
        ? `The file may still be on Telegram. Use Fetch to download it.${m.error ? ` (Last attempt failed: ${m.error})` : ''}`
        : 'This attachment is known only from a backup and cannot be downloaded from Telegram.',
    })
    return { fixed: false, summary: 'The file could not be found', steps }
  }

  private mediaRow(id: number): Media | undefined {
    return this.db.prepare('SELECT id, kind, state, sha256, ext, size, file_name, tg_unique_id, error FROM media WHERE id = ?').get(id) as Media | undefined
  }

  /** A stored attachment of message `rowid` in `role` (other than `except`). */
  private storedOn(rowid: number, role: string, except: number | null): number | null {
    const r = this.db
      .prepare(
        `SELECT md.id FROM message_media mm JOIN media md ON md.id = mm.media_id
         WHERE mm.message_rowid = ? AND mm.role = ? AND md.id IS NOT ? AND md.state = 'stored' AND md.sha256 IS NOT NULL AND md.ext IS NOT NULL
         ORDER BY md.id LIMIT 1`,
      )
      .get(rowid, role, except) as { id: number } | undefined
    return r && this.store.exists(this.mediaRow(r.id)!.sha256!, this.mediaRow(r.id)!.ext!) ? r.id : null
  }

  /** Give `into` the file of `from`; on the same message, drop the now duplicate link. */
  private fold(into: number, from: number, sameRowid: number | null): boolean {
    return this.db.transaction(() => {
      if (!foldStoredMedia(this.db, into, from)) return false
      if (sameRowid !== null) this.db.prepare('DELETE FROM message_media WHERE message_rowid = ? AND media_id = ?').run(sameRowid, from)
      return true
    })()
  }

  /** Other rows of the same message: same Telegram id at the same moment (allowing a time-zone shift), in any chat of the account. */
  private twins(msg: Msg): Msg[] {
    const cols = 'id, account_id, chat_id, message_id, date, sender_user_id, kind'
    const rows =
      msg.message_id !== null
        ? (this.db.prepare(`SELECT ${cols} FROM messages WHERE account_id = ? AND message_id = ? AND id <> ?`).all(msg.account_id, msg.message_id, msg.id) as Msg[])
        : (this.db
            .prepare(`SELECT ${cols} FROM messages WHERE account_id = ? AND date BETWEEN ? AND ? AND kind = ? AND sender_user_id IS ? AND id <> ?`)
            .all(msg.account_id, msg.date - 2, msg.date + 2, msg.kind, msg.sender_user_id, msg.id) as Msg[])
    return rows.filter((r) => timeShift(r.date - msg.date) !== null)
  }

  /** The message's file in an HTML export at `root`. */
  private async inHtml(root: string, msg: Msg, role: string): Promise<Found | null> {
    if (msg.message_id === null || role !== 'main') return null
    const serverId = tdToServerMessageId(msg.message_id)
    const marker = `id="message${serverId}"`
    for (const dir of chatDirs(root)) {
      for (const f of pages(dir)) {
        const html = await fs.promises.readFile(f, 'utf8')
        if (!html.includes(marker)) continue
        const hit = parseHtmlPage(html, dir).messages.find((x) => x.serverId === serverId && x.date !== null && timeShift(x.date - msg.date) !== null)
        if (!hit) continue
        const p = hit.media.find((x) => x.role === 'main')?.localPath ?? null
        const rel = path.relative(root, f)
        return {
          path: p,
          note: hit.mediaHref
            ? `The export lists the file as ${hit.mediaHref} (${rel}), but the file is missing.`
            : `The message is in the export (${rel}) but its file is not. Telegram Desktop leaves out files over the size limit and file types not selected when exporting.`,
        }
      }
    }
    return null
  }

  /** The message's file in a JSON export at `at`. */
  private async inJson(at: string, msg: Msg, role: string): Promise<Found | null> {
    if (msg.message_id === null) return null
    const serverId = tdToServerMessageId(msg.message_id)
    const file = locate(at)
    const baseDir = path.dirname(file)
    for await (const { value } of selectJson(file, (p) => (p.length === 2 && p[0] === 'messages') || (p.length === 5 && p[3] === 'messages'))) {
      const v = value as Record<string, unknown>
      if (v.id !== serverId) continue
      const parsed = convertExportMessage(v, msg.chat_id, null, baseDir)
      if (!parsed || timeShift(parsed.rec.date - msg.date) === null) continue
      const ref = parsed.rec.media.find((x) => x.role === role)
      const raw = role === 'thumbnail' ? v.thumbnail : (v.photo ?? v.file)
      return {
        path: ref?.localPath ?? null,
        note:
          typeof raw === 'string' && !raw.startsWith('(')
            ? `The export lists the file as ${raw}, but the file is missing.`
            : "The message is in the export but its file is not. Telegram Desktop leaves out files over the size limit and file types not selected when exporting.",
      }
    }
    return null
  }
}
