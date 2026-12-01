import fs from 'node:fs'
import path from 'node:path'
import type { OrphanMediaDeleteDTO, OrphanMediaDTO, OrphanMediaItemDTO } from '@safetygram/shared'
import type { DB } from '../db/db.ts'
import { type MediaStore, mimeOf } from './store.ts'

/**
 * A place in the database that refers to media. `sql` selects the referring
 * values as a single column named `ref` (NULLs are ignored); `by` says which
 * media column they match: its id, or Telegram's unique file id.
 */
export interface MediaReference {
  name: string
  by: 'id' | 'tg_unique_id'
  sql: string
}

/**
 * EVERY place that refers to a media row. Media referenced by none of these
 * is shown nowhere and may be deleted, so a feature that stores a media id
 * anywhere new (a table, a column, a JSON field) must add it here, or its
 * files will be offered for deletion by the "unused media" tool and removed
 * when chats are deleted. A query that fails (e.g. a table missing) fails the
 * whole check, so nothing is ever deleted on a partial picture.
 */
export const MEDIA_REFERENCES: MediaReference[] = [
  // Every role: main, thumbnail, cover, and 'previous' (files an edit replaced).
  { name: 'message attachments', by: 'id', sql: 'SELECT media_id AS ref FROM message_media' },
  // Files an earlier version of an edited message showed (JSON array of media ids).
  {
    name: 'message edit history',
    by: 'id',
    sql: 'SELECT j.value AS ref FROM message_versions v, json_each(v.media_json) j WHERE v.media_json IS NOT NULL',
  },
  { name: 'profile photos', by: 'id', sql: 'SELECT photo_media_id AS ref FROM users' },
  { name: 'profile photo history', by: 'id', sql: 'SELECT photo_media_id AS ref FROM user_snapshots' },
  { name: 'chat photos', by: 'id', sql: 'SELECT photo_media_id AS ref FROM chats' },
  { name: 'chat photo history', by: 'id', sql: 'SELECT photo_media_id AS ref FROM chat_snapshots' },
  // Rich messages point at their files by unique id; the files are also linked
  // through message_media, but a block's file is kept even if that link isn't.
  {
    name: 'rich message blocks',
    by: 'tg_unique_id',
    sql: `SELECT t.value AS ref FROM messages m, json_tree(m.extra_json, '$.rich') t
          WHERE m.kind = 'rich' AND m.extra_json IS NOT NULL AND t.key = 'ref' AND t.type = 'text'`,
  },
]

/** Tables that belong to a media row (not references to it): deleted along with it. */
const MEDIA_OWNED_TABLES = ['media_tg']

/** States in which a file may still arrive: such media is never treated as unused. */
export const MEDIA_IN_PROGRESS_STATES = ['pending', 'queued']

/** Stray files newer than this are left alone (a download may be about to record them). */
export const STRAY_GRACE_MS = 60 * 60_000
/** Partial copies in the store's .tmp folder older than this are left over from a crash. */
export const PARTIAL_GRACE_MS = 24 * 60 * 60_000

/** SQL condition (on `media m`) true when nothing in MEDIA_REFERENCES refers to the media. */
function unreferencedWhere(): string {
  const union = (by: MediaReference['by']) =>
    MEDIA_REFERENCES.filter((r) => r.by === by)
      .map((r) => `SELECT ref FROM (${r.sql}) WHERE ref IS NOT NULL`)
      .join(' UNION ')
  const parts = [`m.id NOT IN (${union('id')})`]
  const uniq = union('tg_unique_id')
  if (uniq) parts.push(`(m.tg_unique_id IS NULL OR m.tg_unique_id NOT IN (${uniq}))`)
  return parts.join(' AND ')
}

const inProgressList = () => MEDIA_IN_PROGRESS_STATES.map((s) => `'${s}'`).join(', ')

export interface UnreferencedMediaRow {
  id: number
  kind: string
  state: string
  sha256: Buffer | null
  ext: string | null
  size: number | null
  mime: string | null
  file_name: string | null
  stored_at: number | null
}

/**
 * Media rows nothing refers to (see MEDIA_REFERENCES), optionally only among
 * `ids` (e.g. the media of messages just deleted). Media whose file may still
 * arrive (MEDIA_IN_PROGRESS_STATES) is left out unless `includeInProgress`.
 */
export function findUnreferencedMedia(db: DB, opts: { ids?: number[]; includeInProgress?: boolean } = {}): UnreferencedMediaRow[] {
  const where = [unreferencedWhere()]
  const params: unknown[] = []
  if (!opts.includeInProgress) where.push(`m.state NOT IN (${inProgressList()})`)
  if (opts.ids) {
    if (!opts.ids.length) return []
    where.push('m.id IN (SELECT value FROM json_each(?))')
    params.push(JSON.stringify(opts.ids))
  }
  return db
    .prepare(`SELECT m.id, m.kind, m.state, m.sha256, m.ext, m.size, m.mime, m.file_name, m.stored_at FROM media m WHERE ${where.join(' AND ')} ORDER BY m.id`)
    .all(...params) as UnreferencedMediaRow[]
}

/** Whether anything refers to this media (see MEDIA_REFERENCES). Unknown media counts as unreferenced. */
export function isMediaReferenced(db: DB, mediaId: number): boolean {
  if (!db.prepare('SELECT 1 FROM media WHERE id = ?').get(mediaId)) return false
  return findUnreferencedMedia(db, { ids: [mediaId], includeInProgress: true }).length === 0
}

/** Whether a stored file is still used: some media row (other than a purged one) points at it. */
function fileInUse(db: DB, sha: Buffer, ext: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM media WHERE sha256 = ? AND ext = ? AND state <> 'purged' LIMIT 1").get(sha, ext))
}

async function removeFile(file: string): Promise<number> {
  try {
    const st = await fs.promises.stat(file)
    await fs.promises.rm(file, { force: true })
    return st.size
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return -1
    throw e
  }
}

/**
 * Delete media rows nothing refers to (all of them, or only among `ids`),
 * with their files unless another media row uses the same bytes. Each row is
 * checked again inside the deleting transaction, so media referenced by then
 * is kept. Media whose file may still arrive is never deleted.
 */
export async function deleteUnreferencedMedia(db: DB, store: MediaStore, opts: { ids?: number[] } = {}): Promise<OrphanMediaDeleteDTO> {
  const deleted = db.transaction(() => {
    const rows = findUnreferencedMedia(db, { ids: opts.ids })
    const del = db.prepare('DELETE FROM media WHERE id = ?')
    const owned = MEDIA_OWNED_TABLES.map((t) => db.prepare(`DELETE FROM ${t} WHERE media_id = ?`))
    for (const r of rows) {
      for (const st of owned) st.run(r.id)
      del.run(r.id)
    }
    return rows
  })()
  const result: OrphanMediaDeleteDTO = { rows: deleted.length, files: 0, bytes: 0 }
  const seen = new Set<string>()
  for (const r of deleted) {
    if (!r.sha256 || !r.ext) continue
    const key = `${r.sha256.toString('hex')}.${r.ext}`
    if (seen.has(key)) continue
    seen.add(key)
    if (fileInUse(db, r.sha256, r.ext)) continue
    const size = await removeFile(store.pathFor(r.sha256, r.ext))
    if (size >= 0) {
      result.files++
      result.bytes += size
    }
  }
  return result
}

// ------------------------------------------------------------------ disk scan

interface DiskFile {
  /** Path relative to the store root, with forward slashes. */
  rel: string
  abs: string
  size: number
  mtimeMs: number
}

const HEX2 = /^[0-9a-f]{2}$/
const STORED_NAME = /^([0-9a-f]{64})\.([a-z0-9]{1,8})$/

async function* entries(dir: string): AsyncGenerator<fs.Dirent> {
  let d: fs.Dir
  try {
    d = await fs.promises.opendir(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
  for await (const e of d) yield e
}

async function statFile(abs: string, rel: string): Promise<DiskFile | null> {
  try {
    const st = await fs.promises.stat(abs)
    return st.isFile() ? { rel, abs, size: st.size, mtimeMs: st.mtimeMs } : null
  } catch {
    return null // removed while scanning
  }
}

/**
 * Walk the store: files laid out as <ab>/<cd>/<sha>.<ext> (sha starting with
 * abcd), and the partial copies in .tmp. Anything else in the folder is not
 * the store's and is never touched.
 */
async function walkStore(root: string, onStored: (f: DiskFile, key: string) => void, onPartial: (f: DiskFile) => void): Promise<void> {
  for await (const a of entries(root)) {
    if (a.isDirectory() && a.name === '.tmp') {
      for await (const t of entries(path.join(root, '.tmp'))) {
        if (!t.isFile()) continue
        const f = await statFile(path.join(root, '.tmp', t.name), `.tmp/${t.name}`)
        if (f) onPartial(f)
      }
      continue
    }
    if (!a.isDirectory() || !HEX2.test(a.name)) continue
    for await (const b of entries(path.join(root, a.name))) {
      if (!b.isDirectory() || !HEX2.test(b.name)) continue
      const dir = path.join(root, a.name, b.name)
      for await (const c of entries(dir)) {
        const m = c.isFile() ? STORED_NAME.exec(c.name) : null
        if (!m || !m[1]!.startsWith(a.name + b.name)) continue
        const f = await statFile(path.join(dir, c.name), `${a.name}/${b.name}/${c.name}`)
        if (f) onStored(f, c.name)
      }
    }
  }
}

const SAMPLE = 50

/**
 * Find media nothing uses: media rows nothing refers to (with the bytes their
 * files would free), files in the store no media row points at, and partial
 * copies left in the store's .tmp folder. Changes nothing.
 */
export async function scanOrphanMedia(db: DB, store: MediaStore, opts: { now?: number } = {}): Promise<OrphanMediaDTO> {
  const now = opts.now ?? Date.now()
  const orphans = findUnreferencedMedia(db)
  const orphanIds = new Set(orphans.map((r) => r.id))
  const inProgress = findUnreferencedMedia(db, { includeInProgress: true }).length - orphans.length

  // Files kept by a media row that stays, and files only unused rows point at.
  const used = new Set<string>()
  const onlyOrphans = new Set<string>()
  const rows = db.prepare("SELECT id, sha256, ext FROM media WHERE sha256 IS NOT NULL AND ext IS NOT NULL AND state <> 'purged'").iterate() as IterableIterator<{
    id: number
    sha256: Buffer
    ext: string
  }>
  for (const r of rows) {
    const key = `${r.sha256.toString('hex')}.${r.ext}`
    if (orphanIds.has(r.id)) onlyOrphans.add(key)
    else used.add(key)
  }
  for (const k of used) onlyOrphans.delete(k)

  const result: OrphanMediaDTO = {
    rows: { count: orphans.length, files: 0, bytes: 0, shared: 0, noFile: 0, sample: [] },
    stray: { count: 0, bytes: 0, sample: [] },
    partial: { count: 0, bytes: 0, sample: [] },
    inProgress,
  }
  const strayFiles: DiskFile[] = []
  const fileOf = new Map<string, DiskFile>()
  await walkStore(
    store.root,
    (f, key) => {
      if (onlyOrphans.has(key)) {
        result.rows.files++
        result.rows.bytes += f.size
        fileOf.set(key, f)
      } else if (!used.has(key) && now - f.mtimeMs > STRAY_GRACE_MS) {
        result.stray.count++
        result.stray.bytes += f.size
        if (strayFiles.length < SAMPLE) strayFiles.push(f)
      }
    },
    (f) => {
      if (now - f.mtimeMs <= PARTIAL_GRACE_MS) return
      result.partial.count++
      result.partial.bytes += f.size
      if (result.partial.sample.length < SAMPLE) result.partial.sample.push(fileItem(f, 'partial', null))
    },
  )
  result.stray.sample = strayFiles.map((f) => fileItem(f, 'stray', mimeOf(f.abs, path.extname(f.abs).slice(1), null)))
  // Each record: its own file (freed), a file a kept record also uses, or no file at all.
  const fileKind = (r: UnreferencedMediaRow): 'own' | 'shared' | 'none' => {
    const key = r.sha256 && r.ext ? `${r.sha256.toString('hex')}.${r.ext}` : null
    if (key && fileOf.has(key)) return 'own'
    if (key && used.has(key)) return 'shared'
    return 'none'
  }
  const classified = orphans.map((r) => ({ r, file: fileKind(r) }))
  for (const c of classified) {
    if (c.file === 'shared') result.rows.shared++
    else if (c.file === 'none') result.rows.noFile++
  }
  // Examples: the ones that free space first.
  const order = { own: 0, shared: 1, none: 2 }
  result.rows.sample = classified
    .sort((a, b) => order[a.file] - order[b.file] || a.r.id - b.r.id)
    .slice(0, SAMPLE)
    .map(({ r, file }) => {
      const f = file === 'own' ? fileOf.get(`${r.sha256!.toString('hex')}.${r.ext}`) : undefined
      return {
        kind: 'row',
        mediaId: r.id,
        name: r.file_name ?? `${r.kind}-${r.id}${r.ext ? `.${r.ext}` : ''}`,
        // Only a file that would be freed has a size worth showing.
        size: f ? f.size : null,
        mime: r.mime,
        mediaKind: r.kind,
        state: r.state,
        hasFile: Boolean(f),
        file,
        seenAt: r.stored_at,
      }
    })
  return result
}

function fileItem(f: DiskFile, kind: 'stray' | 'partial', mime: string | null): OrphanMediaItemDTO {
  return { kind, mediaId: null, name: f.rel, size: f.size, mime, mediaKind: null, state: null, hasFile: true, seenAt: Math.round(f.mtimeMs) }
}

/**
 * Delete everything scanOrphanMedia reports, checking each item again first:
 * unreferenced media rows (and their files), stray files in the store no
 * media row points at, and old partial copies.
 */
export async function deleteOrphanMedia(db: DB, store: MediaStore, opts: { now?: number } = {}): Promise<OrphanMediaDeleteDTO> {
  const now = opts.now ?? Date.now()
  const result = await deleteUnreferencedMedia(db, store)
  const used = new Set<string>()
  const rows = db.prepare("SELECT sha256, ext FROM media WHERE sha256 IS NOT NULL AND ext IS NOT NULL AND state <> 'purged'").iterate() as IterableIterator<{
    sha256: Buffer
    ext: string
  }>
  for (const r of rows) used.add(`${r.sha256.toString('hex')}.${r.ext}`)
  const doomed: DiskFile[] = []
  await walkStore(
    store.root,
    (f, key) => {
      if (!used.has(key) && now - f.mtimeMs > STRAY_GRACE_MS) doomed.push(f)
    },
    (f) => {
      if (now - f.mtimeMs > PARTIAL_GRACE_MS) doomed.push(f)
    },
  )
  for (const f of doomed) {
    const m = STORED_NAME.exec(path.basename(f.abs))
    // A download of the same bytes may have recorded the file since the walk.
    if (m && fileInUse(db, Buffer.from(m[1]!, 'hex'), m[2]!)) continue
    const size = await removeFile(f.abs)
    if (size >= 0) {
      result.files++
      result.bytes += size
    }
  }
  return result
}
