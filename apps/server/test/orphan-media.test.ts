import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { DB } from '../src/db/db.ts'
import {
  deleteOrphanMedia,
  deleteUnreferencedMedia,
  findUnreferencedMedia,
  isMediaReferenced,
  PARTIAL_GRACE_MS,
  scanOrphanMedia,
} from '../src/media/orphans.ts'
import { MediaStore } from '../src/media/store.ts'
import { tempDir, testDb } from './helpers.ts'

const HOUR = 3_600_000
const old = new Date(Date.now() - 3 * 24 * HOUR)

function setup() {
  const db = testDb()
  const store = new MediaStore(tempDir('sg-orphan-'))
  db.prepare("INSERT INTO sources (id, account_id, kind, state) VALUES (1, 1, 'live', 'running')").run()
  db.prepare(
    "INSERT INTO messages (id, account_id, chat_id, message_id, date, kind, fingerprint, first_source_id, observed_at) VALUES (1, 1, 10, 1, 1, 'photo', x'00', 1, 0)",
  ).run()
  return { db, store }
}

/** A media row with a stored file (written with an old modification time). */
function addMedia(db: DB, store: MediaStore, opts: { content?: string; state?: string; uniq?: string; ext?: string; kind?: string } = {}): number {
  const content = opts.content ?? crypto.randomUUID()
  const sha = crypto.createHash('sha256').update(content).digest()
  const ext = opts.ext ?? 'jpg'
  const state = opts.state ?? 'stored'
  const id = Number(
    db
      .prepare('INSERT INTO media (tg_unique_id, kind, sha256, size, mime, ext, state, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(opts.uniq ?? null, opts.kind ?? 'photo', sha, content.length, 'image/jpeg', ext, state, 1000).lastInsertRowid,
  )
  db.prepare('INSERT INTO media_tg (media_id, account_id, tg_file_id) VALUES (?, 1, ?)').run(id, id)
  writeStored(store, sha, ext, content)
  return id
}

function writeStored(store: MediaStore, sha: Buffer, ext: string, content: string): string {
  const p = store.pathFor(sha, ext)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
  fs.utimesSync(p, old, old)
  return p
}

function fileOf(db: DB, store: MediaStore, id: number): string {
  const r = db.prepare('SELECT sha256, ext FROM media WHERE id = ?').get(id) as { sha256: Buffer; ext: string }
  return store.pathFor(r.sha256, r.ext)
}

/** One media row referenced from each place that can refer to media. */
function referenceEverywhere(db: DB, store: MediaStore): Record<string, number> {
  const ids: Record<string, number> = {}
  for (const role of ['main', 'thumbnail', 'cover', 'previous']) {
    ids[`message_media:${role}`] = addMedia(db, store)
    db.prepare('INSERT INTO message_media (message_rowid, media_id, role) VALUES (1, ?, ?)').run(ids[`message_media:${role}`], role)
  }
  ids.version = addMedia(db, store)
  ids.version2 = addMedia(db, store)
  db.prepare('INSERT INTO message_versions (message_rowid, version_at, text, source_id, media_json) VALUES (1, 1, NULL, 1, ?)').run(
    JSON.stringify([ids.version, ids.version2]),
  )
  ids.user = addMedia(db, store, { kind: 'profile_photo' })
  db.prepare('INSERT INTO users (user_id, first_seen_at, photo_media_id) VALUES (10, 0, ?)').run(ids.user)
  ids.userSnapshot = addMedia(db, store, { kind: 'profile_photo' })
  db.prepare("INSERT INTO user_snapshots (user_id, account_id, observed_at, user_type, photo_media_id, hash, source_id) VALUES (10, 1, 5, 'regular', ?, x'01', 1)").run(
    ids.userSnapshot,
  )
  ids.chat = addMedia(db, store, { kind: 'chat_photo' })
  db.prepare("INSERT INTO chats (account_id, chat_id, kind, photo_media_id, first_seen_at) VALUES (1, -50, 'basic_group', ?, 0)").run(ids.chat)
  ids.chatSnapshot = addMedia(db, store, { kind: 'chat_photo' })
  db.prepare("INSERT INTO chat_snapshots (account_id, chat_id, observed_at, photo_media_id, hash, source_id) VALUES (1, -50, 5, ?, x'01', 1)").run(ids.chatSnapshot)
  ids.rich = addMedia(db, store, { uniq: 'RICH-UNIQ-1' })
  const doc = { rich: { blocks: [{ k: 'section', blocks: [{ k: 'media', kind: 'photo', ref: 'RICH-UNIQ-1' }] }] } }
  db.prepare(
    "INSERT INTO messages (id, account_id, chat_id, message_id, date, kind, extra_json, fingerprint, first_source_id, observed_at) VALUES (2, 1, 10, 2, 2, 'rich', ?, x'00', 1, 0)",
  ).run(JSON.stringify(doc))
  return ids
}

describe('unused media', () => {
  it('never reports media referenced from any place', async () => {
    const { db, store } = setup()
    const ids = referenceEverywhere(db, store)
    expect(findUnreferencedMedia(db)).toEqual([])
    for (const id of Object.values(ids)) expect(isMediaReferenced(db, id)).toBe(true)
    const scan = await scanOrphanMedia(db, store)
    expect(scan.rows.count).toBe(0)
    expect(scan.stray.count).toBe(0)
    expect(scan.partial.count).toBe(0)
    const del = await deleteOrphanMedia(db, store)
    expect(del).toEqual({ rows: 0, files: 0, bytes: 0 })
    for (const id of Object.values(ids)) expect(fs.existsSync(fileOf(db, store, id))).toBe(true)
  })

  it('reports unreferenced rows, stray files and old partial copies, and deletes only those', async () => {
    const { db, store } = setup()
    const ids = referenceEverywhere(db, store)
    const orphan = addMedia(db, store, { content: 'ORPHAN-BYTES' })
    const orphanFile = fileOf(db, store, orphan)
    // Same bytes as a referenced row: the row goes, the file stays.
    const shared = addMedia(db, store, { content: 'SHARED' })
    db.prepare('INSERT INTO message_media (message_rowid, media_id, role) VALUES (1, ?, ?)').run(shared, 'main')
    const twin = addMedia(db, store, { content: 'SHARED' })
    // Never downloaded: no file.
    const skipped = Number(db.prepare("INSERT INTO media (kind, size, state) VALUES ('video', 5000000, 'skipped_policy')").run().lastInsertRowid)
    // Still downloading: skipped.
    const queued = addMedia(db, store, { state: 'queued' })
    const pending = addMedia(db, store, { state: 'pending' })
    // Stray file no row points at; a fresh one (download in progress) is left alone.
    const straySha = crypto.createHash('sha256').update('STRAY').digest()
    const stray = writeStored(store, straySha, 'mp4', 'STRAY')
    const freshSha = crypto.createHash('sha256').update('FRESH').digest()
    const fresh = store.pathFor(freshSha, 'png')
    fs.mkdirSync(path.dirname(fresh), { recursive: true })
    fs.writeFileSync(fresh, 'FRESH')
    // A file only a purged row points at is stray too.
    const purged = addMedia(db, store, { content: 'PURGED', state: 'purged' })
    db.prepare('INSERT INTO message_media (message_rowid, media_id, role) VALUES (1, ?, ?)').run(purged, 'main')
    const purgedFile = fileOf(db, store, purged)
    // Partial copies: an old one is left over, a new one is being written.
    const partialOld = path.join(store.root, '.tmp', '1-old')
    fs.writeFileSync(partialOld, 'PART')
    fs.utimesSync(partialOld, new Date(Date.now() - PARTIAL_GRACE_MS - HOUR), new Date(Date.now() - PARTIAL_GRACE_MS - HOUR))
    const partialNew = path.join(store.root, '.tmp', '1-new')
    fs.writeFileSync(partialNew, 'PART')
    // Not the store's: never touched.
    const foreign = path.join(store.root, 'notes.txt')
    fs.writeFileSync(foreign, 'mine')
    fs.utimesSync(foreign, old, old)

    expect(findUnreferencedMedia(db).map((r) => r.id)).toEqual([orphan, twin, skipped])
    expect(isMediaReferenced(db, orphan)).toBe(false)
    expect(isMediaReferenced(db, queued)).toBe(false)

    const scan = await scanOrphanMedia(db, store)
    expect(scan.rows.count).toBe(3)
    expect(scan.rows.files).toBe(1)
    expect(scan.rows.bytes).toBe('ORPHAN-BYTES'.length)
    expect([scan.rows.shared, scan.rows.noFile]).toEqual([1, 1])
    expect(scan.rows.sample.map((s) => [s.mediaId, s.file, s.size])).toEqual([
      [orphan, 'own', 'ORPHAN-BYTES'.length],
      [twin, 'shared', null],
      [skipped, 'none', null],
    ])
    expect(scan.inProgress).toBe(2)
    expect(scan.stray.count).toBe(2)
    expect(scan.stray.bytes).toBe('STRAY'.length + 'PURGED'.length)
    expect(scan.stray.sample.map((s) => s.name).sort()).toEqual(
      [path.relative(store.root, stray), path.relative(store.root, purgedFile)].map((p) => p.split(path.sep).join('/')).sort(),
    )
    expect(scan.stray.sample.find((s) => s.name.endsWith('.mp4'))?.mime).toBe('video/mp4')
    expect(scan.partial.count).toBe(1)
    expect(scan.partial.sample[0]?.name).toBe('.tmp/1-old')

    const del = await deleteOrphanMedia(db, store)
    expect(del.rows).toBe(3)
    expect(del.files).toBe(4) // orphan's file, stray, purged-only file, old partial
    expect(del.bytes).toBe('ORPHAN-BYTES'.length + 'STRAY'.length + 'PURGED'.length + 'PART'.length)
    for (const f of [orphanFile, stray, purgedFile, partialOld]) expect(fs.existsSync(f)).toBe(false)
    for (const f of [fresh, partialNew, foreign, fileOf(db, store, shared), fileOf(db, store, queued), fileOf(db, store, pending)]) expect(fs.existsSync(f)).toBe(true)
    for (const id of Object.values(ids)) expect(fs.existsSync(fileOf(db, store, id))).toBe(true)
    const left = (db.prepare('SELECT id FROM media ORDER BY id').all() as { id: number }[]).map((r) => r.id)
    expect(left).not.toContain(orphan)
    expect(left).not.toContain(twin)
    expect(left).toEqual(expect.arrayContaining([shared, queued, pending, purged, ...Object.values(ids)]))
    expect(db.prepare('SELECT count(*) AS c FROM media_tg WHERE media_id IN (?, ?)').get(orphan, twin)).toEqual({ c: 0 })

    const again = await scanOrphanMedia(db, store)
    expect([again.rows.count, again.stray.count, again.partial.count]).toEqual([0, 0, 0])
  })

  it('deletes only the given media when asked about specific ids', async () => {
    const { db, store } = setup()
    const a = addMedia(db, store)
    const b = addMedia(db, store)
    const kept = addMedia(db, store)
    db.prepare('INSERT INTO message_media (message_rowid, media_id, role) VALUES (1, ?, ?)').run(kept, 'main')
    const r = await deleteUnreferencedMedia(db, store, { ids: [a, kept] })
    expect(r.rows).toBe(1)
    expect(r.files).toBe(1)
    expect(db.prepare('SELECT id FROM media ORDER BY id').all()).toEqual([{ id: b }, { id: kept }])
    expect(await deleteUnreferencedMedia(db, store, { ids: [] })).toEqual({ rows: 0, files: 0, bytes: 0 })
  })
})
