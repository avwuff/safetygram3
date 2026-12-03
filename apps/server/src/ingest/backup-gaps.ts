import type { DB } from '../db/db.ts'

/** deleted_how for a message an earlier source had but a later full backup of the chat doesn't. */
export const GONE_FROM_BACKUP = 'missing_from_backup'

/** Backups that hold everything a chat had when they were made (not logs, which can have gaps). */
const FULL_BACKUP_KINDS = "('tg_export_json', 'tg_export_html')"

/** "ChatExport_2023-05-01" / "DataExport_2023-05-01 (2)": the day Telegram Desktop made the export. */
const FOLDER_DATE = /(?:Chat|Data)Export_(\d{4})-(\d{2})-(\d{2})/

interface Coverage {
  id: number
  lo: number
  hi: number
}

/**
 * Finds messages deleted between two backups. A Telegram export contains
 * every message the chat still had when it was made; so a message that an
 * earlier source recorded, dated inside the span a later export covers for
 * that chat, but absent from that export, was deleted in between.
 *
 * Conservative on purpose: only full exports count as proof (Safetygram v1/v2
 * logs can miss messages while offline), messages are matched by Telegram id,
 * the date must fall between the export's first and last message of the chat
 * (an export can be limited to a date range), and the export must be later
 * than every source that has the message. A later backup that does have the
 * message again clears the mark.
 */
export class BackupGaps {
  private readonly db: DB
  private readonly taken = new Map<number, number>()

  constructor(db: DB) {
    this.db = db
  }

  /** When backup `sourceId` was made, at the earliest (unix seconds): its newest message, or the date in its folder name. */
  takenAt(sourceId: number): number {
    const cached = this.taken.get(sourceId)
    if (cached !== undefined) return cached
    const s = this.db.prepare('SELECT taken_at, path FROM sources WHERE id = ?').get(sourceId) as { taken_at: number | null; path: string | null } | undefined
    let t = s?.taken_at ?? null
    if (t === null) {
      const newest = this.db
        .prepare('SELECT max(m.date) AS d FROM message_sources ms JOIN messages m ON m.id = ms.message_rowid WHERE ms.source_id = ?')
        .get(sourceId) as { d: number | null }
      const f = s?.path ? FOLDER_DATE.exec(s.path) : null
      const folder = f ? Date.UTC(Number(f[1]), Number(f[2]) - 1, Number(f[3])) / 1000 : 0
      t = Math.max(newest.d ?? 0, folder)
      this.db.prepare('UPDATE sources SET taken_at = ? WHERE id = ?').run(t, sourceId)
    }
    this.taken.set(sourceId, t)
    return t
  }

  /** Forget the cached time of a backup that was just (re-)imported. */
  reset(sourceId: number): void {
    this.taken.delete(sourceId)
    this.db.prepare('UPDATE sources SET taken_at = NULL WHERE id = ?').run(sourceId)
  }

  /**
   * Until when a message is known to have existed (unix seconds): its date,
   * when Telegram last confirmed it, and when each backup or older log that
   * has it was made. The live log doesn't count: it may have been offline when
   * the message was deleted.
   */
  lastSeen(rowid: number): number {
    const m = this.db.prepare('SELECT date, present_at FROM messages WHERE id = ?').get(rowid) as { date: number; present_at: number | null }
    let t = Math.max(m.date, m.present_at ?? 0)
    for (const s of this.db
      .prepare("SELECT ms.source_id AS id FROM message_sources ms JOIN sources s ON s.id = ms.source_id WHERE ms.message_rowid = ? AND s.kind <> 'live'")
      .all(rowid) as { id: number }[])
      t = Math.max(t, this.takenAt(s.id))
    return t
  }

  /** Re-check every chat backup `sourceId` has messages in. */
  recheckSource(sourceId: number): { marked: number; cleared: number } {
    const chats = this.db
      .prepare('SELECT DISTINCT m.account_id, m.chat_id FROM message_sources ms JOIN messages m ON m.id = ms.message_rowid WHERE ms.source_id = ?')
      .all(sourceId) as { account_id: number; chat_id: number }[]
    const total = { marked: 0, cleared: 0 }
    for (const c of chats) {
      const r = this.recheckChat(c.account_id, c.chat_id)
      total.marked += r.marked
      total.cleared += r.cleared
    }
    return total
  }

  /** Mark (or clear) messages of one chat missing from a later full backup. */
  recheckChat(accountId: number, chatId: number): { marked: number; cleared: number } {
    const covers = this.db
      .prepare(
        `SELECT ms.source_id AS id, min(m.date) AS lo, max(m.date) AS hi
         FROM messages m JOIN message_sources ms ON ms.message_rowid = m.id JOIN sources s ON s.id = ms.source_id
         WHERE m.account_id = ? AND m.chat_id = ? AND s.kind IN ${FULL_BACKUP_KINDS} AND s.state = 'done'
         GROUP BY ms.source_id`,
      )
      .all(accountId, chatId) as Coverage[]
    const inferred = this.db.prepare('SELECT 1 FROM messages WHERE account_id = ? AND chat_id = ? AND deleted_how = ? LIMIT 1').get(accountId, chatId, GONE_FROM_BACKUP)
    if (!covers.length && !inferred) return { marked: 0, cleared: 0 }
    const full = new Set(covers.map((c) => c.id))

    const rows = this.db
      .prepare('SELECT id, message_id, date, present_at, deleted_at, deleted_how FROM messages WHERE account_id = ? AND chat_id = ? AND message_id IS NOT NULL')
      .all(accountId, chatId) as { id: number; message_id: number; date: number; present_at: number | null; deleted_at: number | null; deleted_how: string | null }[]
    const sourcesOf = new Map<number, number[]>()
    for (const r of this.db
      .prepare('SELECT ms.message_rowid AS m, ms.source_id AS s FROM messages m JOIN message_sources ms ON ms.message_rowid = m.id WHERE m.account_id = ? AND m.chat_id = ?')
      .iterate(accountId, chatId) as IterableIterator<{ m: number; s: number }>) {
      const l = sourcesOf.get(r.m)
      if (l) l.push(r.s)
      else sourcesOf.set(r.m, [r.s])
    }

    const mark = this.db.prepare('UPDATE messages SET deleted_at = ?, deleted_how = ? WHERE id = ?')
    const clear = this.db.prepare('UPDATE messages SET deleted_at = NULL, deleted_how = NULL WHERE id = ?')
    let marked = 0
    let cleared = 0
    for (const r of rows) {
      const ours = r.deleted_how === GONE_FROM_BACKUP
      if (r.deleted_at !== null && !ours) continue // deleted for a known reason
      const has = sourcesOf.get(r.id) ?? []
      // Known to exist until at least: its date, when Telegram last confirmed it, and every full backup that has it.
      let seen = Math.max(r.date, r.present_at ?? 0)
      for (const s of has) if (full.has(s)) seen = Math.max(seen, this.takenAt(s))
      let goneBy: number | null = null
      for (const c of covers) {
        if (has.includes(c.id) || r.date < c.lo || r.date > c.hi) continue
        const t = this.takenAt(c.id)
        if (t > seen && (goneBy === null || t < goneBy)) goneBy = t
      }
      if (goneBy !== null) {
        if (!ours) marked++
        if (!ours || r.deleted_at !== goneBy * 1000) mark.run(goneBy * 1000, GONE_FROM_BACKUP, r.id)
      } else if (ours) {
        clear.run(r.id)
        cleared++
      }
    }
    if (marked || cleared) {
      this.db
        .prepare(
          `UPDATE chats SET deleted_count = (SELECT count(*) FROM messages m WHERE m.account_id = chats.account_id AND m.chat_id = chats.chat_id AND m.deleted_at IS NOT NULL)
           WHERE account_id = ? AND chat_id = ?`,
        )
        .run(accountId, chatId)
    }
    return { marked, cleared }
  }
}
