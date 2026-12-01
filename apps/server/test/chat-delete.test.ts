import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Queries } from '../src/api/queries.ts'
import { buildServer } from '../src/api/server.ts'
import type { DB } from '../src/db/db.ts'
import { ChatDeleter } from '../src/ingest/chat-delete.ts'
import type { MediaRef, MessageRecord } from '../src/ingest/types.ts'
import { MediaStore } from '../src/media/store.ts'
import { AccountManager } from '../src/telegram/manager.ts'
import { serverToTdMessageId as td } from '../src/util.ts'
import { importSource, tempDir, testServices } from './helpers.ts'

const PEER = 5501 // the chat to delete (private, with this person)
const GROUP = -100_200 // another chat, which shares some media with it
const OTHER = 5502

/** Two chats; the private one has a file of every kind of sharing. All data made up. */
async function setup() {
  const svc = testServices()
  const live = svc.merge.liveSource(1)
  const backup = importSource(svc.db, 1)
  svc.merge.observeUser(1, live, { userId: PEER, userType: 'regular', firstName: 'Testa' }, 1)
  svc.merge.observeUser(1, live, { userId: OTHER, userType: 'regular', firstName: 'Probe' }, 1)
  svc.merge.observeChat(1, live, { chatId: PEER, kind: 'private', peerUserId: PEER }, 1)
  svc.merge.observeChat(1, live, { chatId: GROUP, kind: 'supergroup', title: 'Synthetic group' }, 1)
  const files = tempDir('sg-files-')
  const msg = (chatId: number, n: number, media: MediaRef[], text: string | null = null): MessageRecord => ({
    chatId,
    messageId: td(n),
    date: 1_600_000_000 + n,
    senderUserId: chatId === PEER ? PEER : OTHER,
    isOutgoing: false,
    kind: media.length ? 'photo' : 'text',
    text,
    replyTo: null,
    forward: null,
    extra: null,
    media,
  })
  /** A message in a backup, its photo stored from a file with `bytes`. */
  const withFile = async (chatId: number, n: number, bytes: string) => {
    const file = path.join(files, `f_${chatId}_${n}.jpg`)
    fs.writeFileSync(file, bytes)
    const r = svc.merge.upsertMessage(1, backup, msg(chatId, n, [{ role: 'main', kind: 'photo', localPath: file }], `caption ${n}`))
    await svc.media.storeImported(r.links[0]!.mediaId, file)
    return { rowid: r.rowid, mediaId: r.links[0]!.mediaId }
  }
  const only = await withFile(PEER, 1, 'bytes only this chat has')
  const sameBytes = await withFile(PEER, 2, 'bytes both chats have')
  const sameBytesThere = await withFile(GROUP, 2, 'bytes both chats have')
  // One media row (same Telegram file) in a message of each chat.
  const fwd = svc.merge.upsertMessage(1, live, msg(PEER, 3, [{ role: 'main', kind: 'photo', tgUniqueId: 'synthetic-fwd' }]))
  svc.merge.upsertMessage(1, live, msg(GROUP, 3, [{ role: 'main', kind: 'photo', tgUniqueId: 'synthetic-fwd' }]))
  // A photo that is also a person's profile photo.
  const avatar = await withFile(PEER, 4, 'bytes of a profile photo')
  svc.db.prepare('UPDATE users SET photo_media_id = ? WHERE user_id = ?').run(avatar.mediaId, OTHER)
  // A photo an earlier version of a message in the other chat showed.
  const versioned = await withFile(PEER, 5, 'bytes an old version shows')
  const groupMsg = svc.db.prepare('SELECT id FROM messages WHERE account_id = 1 AND chat_id = ? LIMIT 1').get(GROUP) as { id: number }
  svc.db
    .prepare('INSERT INTO message_versions (message_rowid, version_at, text, source_id, media_json) VALUES (?, 1, NULL, ?, ?)')
    .run(groupMsg.id, live, JSON.stringify([versioned.mediaId]))
  // Searchable text, an edit, an alert, a policy, a merged-in copy.
  svc.merge.upsertMessage(1, live, msg(PEER, 6, [], 'a unique zebracorn phrase'))
  svc.merge.upsertMessage(1, live, msg(PEER, 6, [], 'a unique zebracorn phrase, edited'), 1_700_000_000_000)
  svc.events.record({ accountId: 1, chatId: PEER, kind: 'messages_deleted', detail: { count: 1 } })
  svc.settings.setChatPolicy(1, PEER, { mode: 'ignore' })
  svc.db.prepare('INSERT INTO chat_aliases (account_id, from_chat_id, to_chat_id, merged_at) VALUES (1, -999, ?, 1)').run(PEER)
  svc.merge.reloadAliases()
  const store = new MediaStore(svc.cfg.mediaDir)
  const deleter = new ChatDeleter(svc.db, svc.merge, svc.settings, store)
  const fileOf = (mediaId: number) => svc.media.filePath(mediaId)?.path ?? null
  return { svc, live, backup, msg, deleter, only, sameBytes, sameBytesThere, fwd, avatar, versioned, fileOf }
}

const count = (svc: { db: DB }, sql: string, ...args: unknown[]) => (svc.db.prepare(sql).get(...args) as { n: number }).n

describe('permanently deleting a chat', () => {
  it('plans what goes: messages, media nothing else uses, bytes freed', async () => {
    const { deleter } = await setup()
    const plan = deleter.plan(1, PEER)
    expect(plan).toMatchObject({ chatId: PEER, messages: 6, media: 5, mediaRemoved: 2, mediaKept: 3 })
    expect(plan.bytesFreed).toBe('bytes only this chat has'.length) // the other orphan's bytes are stored for the group too
    expect(deleter.plan(1, -999).chatId).toBe(PEER) // a merged-away id means the chat it was merged into
  })

  it("deletes the chat's rows and its unshared files, keeps everything shared", async () => {
    const { svc, deleter, only, sameBytes, sameBytesThere, fwd, avatar, versioned, fileOf } = await setup()
    const onlyFile = fileOf(only.mediaId)!
    const sharedFile = fileOf(sameBytes.mediaId)!
    expect(fs.existsSync(onlyFile)).toBe(true)
    const rowids = (svc.db.prepare('SELECT id FROM messages WHERE account_id = 1 AND chat_id = ?').all(PEER) as { id: number }[]).map((r) => r.id)
    const fts = () => count(svc, "SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'zebracorn'")
    expect(fts()).toBe(1)

    const r = await deleter.delete(1, PEER)
    expect(r).toMatchObject({ messages: 6, mediaRemoved: 2, filesRemoved: 1 })

    expect(count(svc, 'SELECT count(*) AS n FROM messages WHERE account_id = 1 AND chat_id = ?', PEER)).toBe(0)
    const inRows = `(${rowids.join(',')})`
    for (const t of ['message_media', 'message_versions', 'message_sources']) {
      expect(count(svc, `SELECT count(*) AS n FROM ${t} WHERE message_rowid IN ${inRows}`), t).toBe(0)
    }
    expect(fts()).toBe(0)
    for (const t of ['chats', 'chat_snapshots', 'chat_policies', 'events']) {
      expect(count(svc, `SELECT count(*) AS n FROM ${t} WHERE account_id = 1 AND chat_id = ?`, PEER), t).toBe(0)
    }
    expect(count(svc, 'SELECT count(*) AS n FROM chat_aliases WHERE account_id = 1 AND (to_chat_id = ? OR from_chat_id = -999)', PEER)).toBe(0)
    expect(svc.settings.getChatPolicy(1, PEER)).toBeNull()

    // Unshared: row and file gone. Same bytes as the group's photo: row gone, file kept.
    expect(count(svc, 'SELECT count(*) AS n FROM media WHERE id IN (?, ?)', only.mediaId, sameBytes.mediaId)).toBe(0)
    expect(fs.existsSync(onlyFile)).toBe(false)
    expect(fs.existsSync(sharedFile)).toBe(true)
    expect(fileOf(sameBytesThere.mediaId)).toBe(sharedFile)
    // Used elsewhere (other chat's message, a person's photo, an old version there): kept with their files.
    for (const id of [fwd.mediaIds[0]!, avatar.mediaId, versioned.mediaId]) {
      expect(count(svc, 'SELECT count(*) AS n FROM media WHERE id = ?', id)).toBe(1)
    }
    expect(fs.existsSync(fileOf(avatar.mediaId)!)).toBe(true)
    expect(fs.existsSync(fileOf(versioned.mediaId)!)).toBe(true)

    // The other chat and the people are untouched.
    expect(count(svc, 'SELECT count(*) AS n FROM messages WHERE account_id = 1 AND chat_id = ?', GROUP)).toBe(2)
    expect(count(svc, 'SELECT count(*) AS n FROM users WHERE user_id IN (?, ?)', PEER, OTHER)).toBe(2)
    expect(() => deleter.plan(1, PEER)).toThrow(/not found/)
  })

  it('reappears as a new chat when a message arrives afterwards, and a backup can be imported again', async () => {
    const { svc, live, backup, msg, deleter } = await setup()
    await deleter.delete(1, PEER)
    svc.merge.upsertMessage(1, live, msg(PEER, 7, [], 'hello again'))
    const q = new Queries(svc.db, svc.dir, svc.settings)
    expect(q.chat(1, PEER)).toMatchObject({ chatId: PEER })
    expect(q.messagePage(1, PEER, { limit: 10 }).messages.map((m) => m.text)).toEqual(['hello again'])
    // The same backup again: its messages go in again (no dedupe record points at the deleted rows).
    const again = svc.merge.upsertMessage(1, backup, msg(PEER, 1, [], 'caption 1'))
    expect(again.inserted).toBe(true)
    // The merged-away id is no longer redirected: it is its own chat again.
    expect(svc.merge.chatId(1, -999)).toBe(-999)
  })
})

describe('chat delete API', () => {
  let app: FastifyInstance
  let cookie = ''
  let svc: Awaited<ReturnType<typeof setup>>['svc']
  beforeAll(async () => {
    ;({ svc } = await setup())
    app = await buildServer({ svc, accounts: new AccountManager(svc) })
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'synthetic password' } })
    cookie = String(res.headers['set-cookie']).split(';')[0]!
  })
  afterAll(async () => app.close())

  it('previews, refuses a wrong password, then deletes', async () => {
    const plan = await app.inject({ url: `/api/chats/1/${PEER}/delete`, headers: { cookie } })
    expect(plan.json()).toMatchObject({ messages: 6, mediaRemoved: 2 })
    const wrong = await app.inject({ method: 'POST', url: `/api/chats/1/${PEER}/delete`, headers: { cookie }, payload: { password: 'not it' }, remoteAddress: '10.0.0.7' })
    expect(wrong.statusCode).toBe(403)
    expect(count(svc, 'SELECT count(*) AS n FROM messages WHERE chat_id = ?', PEER)).toBe(6)
    const ok = await app.inject({ method: 'POST', url: `/api/chats/1/${PEER}/delete`, headers: { cookie }, payload: { password: 'synthetic password' } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ messages: 6 })
    expect((await app.inject({ url: `/api/chats/1/${PEER}`, headers: { cookie } })).statusCode).toBe(404)
    expect((await app.inject({ url: `/api/chats/1/${GROUP}`, headers: { cookie } })).statusCode).toBe(200)
  })
})
