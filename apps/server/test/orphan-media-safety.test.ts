// Deleting "unused media" must never touch media the app still shows anywhere.
// Builds data through the real ingest paths (messages, edits that swap a photo,
// rich messages, profile and group photos changing over time, a group photo
// message, an import later cleared, two chats merged), deletes everything the
// tool offers, and checks every media the app can still show keeps its record
// and its file.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Queries } from '../src/api/queries.ts'
import { Consolidator } from '../src/ingest/consolidate.ts'
import type { MediaRef, MessageRecord } from '../src/ingest/types.ts'
import { deleteOrphanMedia, scanOrphanMedia } from '../src/media/orphans.ts'
import { MediaStore } from '../src/media/store.ts'
import { testServices } from './helpers.ts'

const ME = 100
const ANN = 201
const BOB = 202
const GROUP = -3001
const OTHER_GROUP = -3002
const T = 1_700_000_000

const photo = (uniq: string | null, role: MediaRef['role'] = 'main', kind = 'photo'): MediaRef => ({ role, kind, tgUniqueId: uniq, mime: 'image/jpeg', size: 10 })

describe('deleting unused media', () => {
  it('keeps every media the app still shows, with its file', async () => {
    const svc = testServices()
    const { db, merge } = svc
    const store = new MediaStore(svc.mediaRoot)
    const q = new Queries(db, svc.dir, svc.settings)
    db.prepare('UPDATE accounts SET tg_user_id = ? WHERE account_id = 1').run(ME)
    const live = merge.liveSource(1)
    let id = 1
    const msg = (chatId: number, from: number, extra: Partial<MessageRecord> = {}): MessageRecord => ({
      chatId,
      messageId: id++ * 2 ** 20,
      date: T + id,
      senderUserId: from,
      isOutgoing: from === ME,
      kind: 'text',
      text: `m${id}`,
      media: [],
      ...extra,
    })

    // People, with profile photos that change (the old ones are history).
    merge.observeUser(1, live, { userId: ME, userType: 'regular', firstName: 'Me' })
    merge.observeUser(1, live, { userId: ANN, userType: 'regular', firstName: 'Ann', photo: photo('ann-1', 'main', 'profile_photo') }, 1000)
    merge.observeUser(1, live, { userId: ANN, userType: 'regular', firstName: 'Ann', photo: photo('ann-2', 'main', 'profile_photo') }, 2000)
    merge.observeUser(1, live, { userId: BOB, userType: 'regular', firstName: 'Bob', photo: photo('bob-1', 'main', 'profile_photo') }, 1000)
    // A group whose icon changes, and a private chat.
    merge.observeChat(1, live, { chatId: GROUP, kind: 'supergroup', title: 'Club', photo: photo('club-1', 'main', 'chat_photo') }, 1000)
    merge.observeChat(1, live, { chatId: GROUP, kind: 'supergroup', title: 'Club', photo: photo('club-2', 'main', 'chat_photo') }, 2000)
    merge.observeChat(1, live, { chatId: ANN, kind: 'private', peerUserId: ANN })
    merge.observeChat(1, live, { chatId: OTHER_GROUP, kind: 'supergroup', title: 'Other' })

    // Messages with files: photo + thumbnail, a video with a cover, a file shared by two chats.
    merge.upsertMessage(1, live, msg(GROUP, ANN, { kind: 'photo', media: [photo('p-1'), photo('p-1-thumb', 'thumbnail', 'thumbnail')] }))
    merge.upsertMessage(1, live, msg(GROUP, BOB, { kind: 'video', media: [{ ...photo('v-1', 'main', 'video'), mime: 'video/mp4' }, photo('v-1-cover', 'cover')] }))
    merge.upsertMessage(1, live, msg(GROUP, ANN, { kind: 'photo', media: [photo('shared-1')] }))
    merge.upsertMessage(1, live, msg(ANN, ANN, { kind: 'photo', media: [photo('shared-1')] }))
    // A group photo change announced in the chat.
    merge.upsertMessage(1, live, msg(GROUP, BOB, { kind: 'service', text: 'changed the group photo', extra: { type: 'messageChatChangePhoto' }, media: [photo('club-msg', 'main', 'chat_photo')] }))
    // A rich message pointing at its file.
    merge.upsertMessage(
      1,
      live,
      msg(GROUP, ANN, { kind: 'rich', text: 'rich', extra: { rich: { blocks: [{ k: 'media', kind: 'photo', ref: 'rich-1' }] } }, media: [photo('rich-1')] }),
    )
    // An edit that swaps the photo: the old one stays as the earlier version.
    const edited = msg(ANN, ME, { kind: 'photo', text: 'before', media: [photo('edit-old')] })
    merge.upsertMessage(1, live, edited)
    merge.applyEdit(1, live, { ...edited, text: 'after', media: [photo('edit-new')] })
    // A message in a chat later merged into another.
    merge.upsertMessage(1, live, msg(OTHER_GROUP, BOB, { kind: 'photo', media: [photo('other-1')] }))

    // An import of Ann's chat whose files have no Telegram ids, one with the same bytes as a live file; then cleared.
    const imp = Number(db.prepare("INSERT INTO sources (account_id, kind, started_at, state) VALUES (1, 'tg_export_html', 1, 'done')").run().lastInsertRowid)
    merge.upsertMessage(1, imp, msg(ANN, ANN, { kind: 'photo', date: T - 500, media: [photo(null)] }))
    merge.upsertMessage(1, imp, msg(ANN, ANN, { kind: 'photo', date: T - 400, media: [photo(null)] }))
    merge.upsertMessage(1, imp, msg(ANN, ANN, { kind: 'photo', date: T - 300, media: [photo(null)] }))

    // Store every file. Bytes come from the Telegram id (imports: from the row), so one import file has the same bytes as a live one.
    const rows = db.prepare('SELECT id, tg_unique_id FROM media').all() as { id: number; tg_unique_id: string | null }[]
    const imported = rows.filter((r) => r.tg_unique_id === null)
    for (const r of rows) {
      const content = r.tg_unique_id ?? (r.id === imported[0]!.id ? 'shared-1' : `import-${r.id}`)
      const sha = crypto.createHash('sha256').update(content).digest()
      const file = store.pathFor(sha, 'jpg')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
      db.prepare("UPDATE media SET state = 'stored', sha256 = ?, ext = 'jpg', size = ?, stored_at = 1 WHERE id = ?").run(sha, content.length, r.id)
    }
    // Leftovers that are really unused: a record nobody refers to (never downloaded), and a stray old file.
    db.prepare("INSERT INTO media (kind, state) VALUES ('video', 'skipped_policy')").run()

    const consolidate = new Consolidator(db, merge)
    consolidate.clearImported(ANN)
    consolidate.mergeChats(1, OTHER_GROUP, GROUP, GROUP)

    // Everything the app can show: messages (and their earlier versions), people and their history, chats and theirs.
    const shown = () => {
      const ids = new Map<number, string>()
      const add = (mediaId: number | null | undefined, where: string) => mediaId && ids.set(mediaId, where)
      const chats = db.prepare('SELECT account_id, chat_id, photo_media_id FROM chats').all() as { account_id: number; chat_id: number; photo_media_id: number | null }[]
      for (const c of chats) {
        add(c.photo_media_id, `chat ${c.chat_id} photo`)
        for (const m of q.messagePage(c.account_id, c.chat_id, { start: true, limit: 200 }).messages) {
          for (const md of m.media) add(md.id, `message ${m.rowid} ${md.role}`)
          for (const v of q.messageVersions(m.rowid)) for (const md of v.media ?? []) add(md.id, `message ${m.rowid} earlier version`)
        }
        const info = q.chatInfo(c.account_id, c.chat_id)
        for (const t of info?.titles ?? []) add(t.photoMediaId, `chat ${c.chat_id} icon history`)
        for (const p of info?.photoChanges ?? []) add(p.photoMediaId, `chat ${c.chat_id} icon change message`)
      }
      for (const u of [ME, ANN, BOB]) {
        const d = q.user(u)!
        add(d.identity.photoMediaId, `person ${u} photo`)
        for (const s of d.snapshots) add(s.photoMediaId, `person ${u} photo history`)
      }
      return ids
    }
    const before = shown()
    // Sanity: the setup really shows these (so the test checks something).
    const uniq = (mediaId: number) => (db.prepare('SELECT tg_unique_id AS u FROM media WHERE id = ?').get(mediaId) as { u: string | null }).u
    const shownUniq = new Set([...before.keys()].map(uniq))
    for (const u of ['ann-1', 'ann-2', 'bob-1', 'club-1', 'club-2', 'p-1', 'p-1-thumb', 'v-1', 'v-1-cover', 'shared-1', 'club-msg', 'rich-1', 'edit-old', 'edit-new', 'other-1'])
      expect(shownUniq, u).toContain(u)

    const scan = await scanOrphanMedia(db, store)
    expect(scan.rows.count).toBeGreaterThanOrEqual(4) // the three cleared imports and the skipped record
    expect(scan.rows.shared).toBeGreaterThanOrEqual(1) // the cleared import with the same bytes as a live file
    for (const s of scan.rows.sample) expect(before.has(s.mediaId!), `offered media ${s.mediaId} is shown`).toBe(false)

    const del = await deleteOrphanMedia(db, store)
    expect(del.rows).toBe(scan.rows.count)
    expect(del.files).toBe(scan.rows.files)

    // Nothing shown went: same media shown, each with its record stored and its file on disk.
    const after = shown()
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
    for (const [mediaId, where] of before) {
      const r = db.prepare('SELECT state, sha256, ext FROM media WHERE id = ?').get(mediaId) as { state: string; sha256: Buffer; ext: string } | undefined
      expect(r, `${where}: record kept`).toBeDefined()
      expect(r!.state, where).toBe('stored')
      expect(fs.existsSync(store.pathFor(r!.sha256, r!.ext)), `${where}: file kept`).toBe(true)
    }
    // And a second pass finds nothing more.
    const again = await scanOrphanMedia(db, store)
    expect(again.rows.count).toBe(0)
  })
})
