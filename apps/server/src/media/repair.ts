import type { DB } from '../db/db.ts'
import type { MediaStore } from './store.ts'

interface MediaRow {
  id: number
  state: string
  sha256: Buffer | null
  ext: string | null
  size: number | null
  mime: string | null
  stored_at: number | null
  purge_after: number | null
}

/**
 * Give media `into` (no file yet) the stored file of media `from`: the same
 * attachment, recorded twice (e.g. once by the live log, which never
 * downloaded it, and once by a backup that had the file). `into` keeps its
 * Telegram ids, and the file is kept as long as the copy's was.
 */
export function foldStoredMedia(db: DB, into: number, from: number): boolean {
  const f = db.prepare('SELECT * FROM media WHERE id = ?').get(from) as MediaRow | undefined
  if (!f || f.state !== 'stored' || !f.sha256 || !f.ext) return false
  return (
    db
      .prepare(
        `UPDATE media SET state = 'stored', sha256 = ?, ext = ?, size = coalesce(?, size), mime = coalesce(mime, ?), stored_at = ?,
           error = NULL, purge_after = ? WHERE id = ? AND state <> 'stored'`,
      )
      .run(f.sha256, f.ext, f.size, f.mime, f.stored_at, f.purge_after, into).changes > 0
  )
}

/**
 * Attach `fromRowid`'s media to message `intoRowid` (the same message, being
 * combined). An attachment the message already has in the same role and kind
 * is the same one: its file is filled in from the other copy where it has
 * none, instead of the message ending up with two (of which the one without a
 * file is shown).
 */
export function combineMessageMedia(db: DB, intoRowid: number, fromRowid: number): void {
  const links = (rowid: number) =>
    db
      .prepare(
        `SELECT mm.media_id AS id, mm.role, md.kind, md.state FROM message_media mm JOIN media md ON md.id = mm.media_id
         WHERE mm.message_rowid = ? ORDER BY mm.media_id`,
      )
      .all(rowid) as { id: number; role: string; kind: string; state: string }[]
  const have = links(intoRowid)
  const add = db.prepare('INSERT OR IGNORE INTO message_media (message_rowid, media_id, role) VALUES (?, ?, ?)')
  const used = new Set<number>()
  for (const l of links(fromRowid)) {
    const twin = have.find((h) => !used.has(h.id) && h.role === l.role && h.kind === l.kind)
    if (!twin) {
      add.run(intoRowid, l.id, l.role)
      continue
    }
    used.add(twin.id)
    if (twin.id === l.id || twin.state === 'stored') continue
    if (l.state === 'stored') foldStoredMedia(db, twin.id, l.id)
    else add.run(intoRowid, l.id, l.role) // neither has the file: keep both, either may still get it
  }
}

export interface MediaRepairResult {
  /** Media given a file another copy of the same attachment had. */
  relinked: number
  /** Media marked stored again because its file is in the store. */
  found: number
  /** Media marked stored whose file is gone from the store. */
  missing: number
}

/**
 * Fix media whose file is on disk but isn't shown:
 * - a message with two copies of an attachment (same role and kind), one with
 *   the file and one without, as merging chats used to leave: the file is
 *   given to the copy without it (which is the one shown);
 * - media not marked stored although its file is in the store (except media
 *   removed by a retention policy, whose bytes another copy may still use).
 * Counts media marked stored whose file is gone, without changing them.
 */
export function repairMedia(db: DB, store: MediaStore, opts: { dryRun?: boolean } = {}): MediaRepairResult {
  const run = () => {
    const result: MediaRepairResult = { relinked: 0, found: 0, missing: 0 }
    const pairs = db
      .prepare(
        `SELECT a.message_rowid AS rowid, a.media_id AS missing, b.media_id AS stored
         FROM message_media a JOIN media ma ON ma.id = a.media_id
         JOIN message_media b ON b.message_rowid = a.message_rowid AND b.role = a.role AND b.media_id <> a.media_id
         JOIN media mb ON mb.id = b.media_id
         WHERE ma.state <> 'stored' AND mb.state = 'stored' AND mb.kind = ma.kind AND mb.sha256 IS NOT NULL AND mb.ext IS NOT NULL
         ORDER BY a.message_rowid, a.media_id, b.media_id`,
      )
      .all() as { rowid: number; missing: number; stored: number }[]
    const done = new Set<string>()
    const unlink = db.prepare('DELETE FROM message_media WHERE message_rowid = ? AND media_id = ?')
    for (const p of pairs) {
      const a = `${p.rowid}:${p.missing}`
      const b = `${p.rowid}:${p.stored}`
      if (done.has(a) || done.has(b)) continue
      done.add(a).add(b)
      if (foldStoredMedia(db, p.missing, p.stored)) {
        unlink.run(p.rowid, p.stored)
        result.relinked++
      }
    }
    const rows = db.prepare('SELECT id, state, sha256, ext FROM media WHERE sha256 IS NOT NULL AND ext IS NOT NULL').iterate() as IterableIterator<{
      id: number
      state: string
      sha256: Buffer
      ext: string
    }>
    const found: number[] = []
    for (const m of rows) {
      const exists = store.exists(m.sha256, m.ext)
      if (m.state !== 'stored' && m.state !== 'purged' && exists) found.push(m.id)
      else if (m.state === 'stored' && !exists) result.missing++
    }
    const mark = db.prepare("UPDATE media SET state = 'stored', error = NULL WHERE id = ?")
    for (const id of found) mark.run(id)
    result.found = found.length
    return result
  }
  if (!opts.dryRun) return db.transaction(run)()
  // A dry run does the same work and rolls it back.
  let preview: MediaRepairResult | null = null
  try {
    db.transaction(() => {
      preview = run()
      throw new DryRun()
    })()
  } catch (e) {
    if (!(e instanceof DryRun)) throw e
  }
  return preview!
}

class DryRun extends Error {}
