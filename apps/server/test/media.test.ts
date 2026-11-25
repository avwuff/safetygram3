import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { FileMismatchError, StaleFileRefError, type TdFileOps } from '../src/media/service.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { fakeClock, tempDir, testServices } from './helpers.ts'

function fakeOps(contents: Record<number, string>) {
  const dir = tempDir('sg-td-')
  const deleted: number[] = []
  const downloaded: number[] = []
  const ops: TdFileOps = {
    async download({ fileId }) {
      downloaded.push(fileId)
      if (!(fileId in contents)) return null
      const p = path.join(dir, `f${fileId}`)
      fs.writeFileSync(p, contents[fileId]!)
      return { path: p, fileId }
    },
    async deleteLocal(fileId) {
      deleted.push(fileId)
    },
  }
  return { ops, deleted, downloaded }
}

function setup() {
  const clock = fakeClock()
  const svc = testServices({ clock })
  const live = svc.merge.liveSource(1)
  svc.merge.observeChat(1, live, { chatId: 10, kind: 'private', peerUserId: 10 })
  svc.merge.observeChat(1, live, { chatId: -50, kind: 'basic_group' })
  return { svc, live, clock }
}

const photo = (fileId: number, uniq: string, size = 100) => ({ role: 'main' as const, kind: 'photo', tgUniqueId: uniq, tgFileId: fileId, size, mime: 'image/jpeg' })

describe('MediaService', () => {
  it('downloads per policy into the content-addressed store and frees tdlib copy', async () => {
    const { svc, live } = setup()
    const { ops, deleted } = fakeOps({ 1: 'PHOTO-BYTES' })
    svc.media.attach(1, ops)
    const r = svc.merge.upsertMessage(1, live, { chatId: 10, messageId: serverToTdMessageId(1), date: 1, isOutgoing: false, kind: 'photo', text: null, media: [photo(1, 'u1')] })
    svc.media.handleMessageMedia({ accountId: 1, chatId: 10, chatKind: 'private', messageKind: 'photo' }, r.mediaIds)
    await svc.media.idle()
    const m = svc.db.prepare('SELECT state, ext, size, purge_after FROM media').get()
    expect(m).toEqual({ state: 'stored', ext: 'jpg', size: 11, purge_after: null })
    const f = svc.media.filePath(r.mediaIds[0]!)!
    expect(fs.readFileSync(f.path, 'utf8')).toBe('PHOTO-BYTES')
    expect(f.path).toContain(path.join(svc.mediaRoot, ''))
    expect(deleted).toEqual([1])
  })

  it('identical bytes from different Telegram files are stored once', async () => {
    const { svc, live } = setup()
    svc.media.attach(1, fakeOps({ 1: 'SAME', 2: 'SAME' }).ops)
    for (const [i, u] of [[1, 'a'], [2, 'b']] as const) {
      const r = svc.merge.upsertMessage(1, live, { chatId: 10, messageId: serverToTdMessageId(i), date: i, isOutgoing: false, kind: 'photo', text: null, media: [photo(i, u)] })
      svc.media.handleMessageMedia({ accountId: 1, chatId: 10, chatKind: 'private', messageKind: 'photo' }, r.mediaIds)
    }
    await svc.media.idle()
    const shas = svc.db.prepare('SELECT DISTINCT hex(sha256) h FROM media').all()
    expect(shas).toHaveLength(1)
  })

  it('group defaults: voice kept 30 days, video skipped, oversized marked too_large', async () => {
    const { svc, live, clock } = setup()
    const { ops, downloaded } = fakeOps({ 1: 'voice', 2: 'video', 3: 'big' })
    svc.media.attach(1, ops)
    const add = (id: number, kind: string, size: number) => {
      const r = svc.merge.upsertMessage(1, live, {
        chatId: -50,
        messageId: serverToTdMessageId(id),
        date: id,
        isOutgoing: false,
        kind,
        text: null,
        media: [{ role: 'main', kind, tgUniqueId: `g${id}`, tgFileId: id, size }],
      })
      svc.media.handleMessageMedia({ accountId: 1, chatId: -50, chatKind: 'basic_group', messageKind: kind }, r.mediaIds)
    }
    add(1, 'voice', 100)
    add(2, 'video', 100)
    add(3, 'photo', 50 * 1024 * 1024)
    await svc.media.idle()
    expect(downloaded).toEqual([1])
    const states = svc.db.prepare('SELECT tg_unique_id u, state, purge_after FROM media ORDER BY id').all()
    expect(states).toEqual([
      { u: 'g1', state: 'stored', purge_after: clock() + 30 * 86_400_000 },
      { u: 'g2', state: 'skipped_policy', purge_after: null },
      { u: 'g3', state: 'too_large', purge_after: null },
    ])
  })

  it('per-chat override beats the type default', async () => {
    const { svc, live } = setup()
    const { ops, downloaded } = fakeOps({ 7: 'v' })
    svc.media.attach(1, ops)
    svc.settings.setChatPolicy(1, -50, {
      mode: 'custom',
      media: { download: true, kinds: ['video'], maxSizeBytes: 1e9, retentionDays: null },
    })
    const r = svc.merge.upsertMessage(1, live, { chatId: -50, messageId: 7, date: 7, isOutgoing: false, kind: 'video', text: null, media: [{ role: 'main', kind: 'video', tgUniqueId: 'v7', tgFileId: 7, size: 10 }] })
    svc.media.handleMessageMedia({ accountId: 1, chatId: -50, chatKind: 'basic_group', messageKind: 'video' }, r.mediaIds)
    await svc.media.idle()
    expect(downloaded).toEqual([7])
  })

  it('sweep purges expired unpinned media, keeps pinned (deleted-message) media', async () => {
    const { svc, live, clock } = setup()
    svc.media.attach(1, fakeOps({ 1: 'one', 2: 'two' }).ops)
    const ids: number[] = []
    for (const i of [1, 2]) {
      const r = svc.merge.upsertMessage(1, live, { chatId: -50, messageId: serverToTdMessageId(i), date: i, isOutgoing: false, kind: 'photo', text: null, media: [photo(i, `p${i}`)] })
      svc.media.handleMessageMedia({ accountId: 1, chatId: -50, chatKind: 'basic_group', messageKind: 'photo' }, r.mediaIds)
      ids.push(r.rowid)
    }
    await svc.media.idle()
    svc.media.pinForMessages([ids[1]!]) // message 2 was deleted
    clock.advance(31 * 86_400_000)
    expect(await svc.media.sweep()).toBe(1)
    const states = svc.db.prepare('SELECT state, pinned FROM media ORDER BY id').all()
    expect(states).toEqual([
      { state: 'purged', pinned: 0 },
      { state: 'stored', pinned: 1 },
    ])
  })

  it('imported media is never purged, even when it was first downloaded under a retention limit', async () => {
    const { svc, live, clock } = setup()
    svc.media.attach(1, fakeOps({ 1: 'one' }).ops)
    const r = svc.merge.upsertMessage(1, live, { chatId: -50, messageId: serverToTdMessageId(1), date: 1, isOutgoing: false, kind: 'photo', text: null, media: [photo(1, 'p1')] })
    svc.media.handleMessageMedia({ accountId: 1, chatId: -50, chatKind: 'basic_group', messageKind: 'photo' }, r.mediaIds)
    await svc.media.idle()
    expect(svc.db.prepare('SELECT purge_after FROM media').get()).toEqual({ purge_after: clock() + 30 * 86_400_000 })
    const src = path.join(tempDir('sg-imp-'), 'p.jpg')
    fs.writeFileSync(src, 'one')
    expect(await svc.media.storeImported(r.mediaIds[0]!, src)).toBe('exists')
    clock.advance(31 * 86_400_000)
    expect(await svc.media.sweep()).toBe(0)
    expect(svc.db.prepare('SELECT state, purge_after FROM media').get()).toEqual({ state: 'stored', purge_after: null })
  })

  it('self-destructing media is captured even when policy says no', async () => {
    const { svc, live } = setup()
    const { ops, downloaded } = fakeOps({ 3: 'secret' })
    svc.media.attach(1, ops)
    const r = svc.merge.upsertMessage(1, live, { chatId: -50, messageId: 3, date: 3, isOutgoing: false, kind: 'video', text: null, media: [{ role: 'main', kind: 'video', tgUniqueId: 's3', tgFileId: 3 }] })
    svc.media.handleMessageMedia({ accountId: 1, chatId: -50, chatKind: 'basic_group', messageKind: 'video', selfDestructing: true }, r.mediaIds)
    await svc.media.idle()
    expect(downloaded).toEqual([3])
  })

  it('unavailable downloads are recorded', async () => {
    const { svc, live } = setup()
    svc.media.attach(1, fakeOps({}).ops)
    const r = svc.merge.upsertMessage(1, live, { chatId: 10, messageId: 1, date: 1, isOutgoing: false, kind: 'photo', text: null, media: [photo(1, 'gone')] })
    svc.media.handleMessageMedia({ accountId: 1, chatId: 10, chatKind: 'private', messageKind: 'photo' }, r.mediaIds)
    await svc.media.idle()
    expect(svc.db.prepare('SELECT state FROM media').get()).toEqual({ state: 'unavailable' })
  })

  it('re-checks files stored before verification and replaces a wrong one', async () => {
    const { svc, live } = setup()
    const { ops } = fakeOps({ 1: 'MESSAGE-PHOTO', 2: 'REAL-AVATAR' })
    svc.media.attach(1, ops)
    // A message photo, downloaded correctly.
    const r = svc.merge.upsertMessage(1, live, { chatId: 10, messageId: 1, date: 1, isOutgoing: false, kind: 'photo', text: null, media: [photo(1, 'msg')] })
    svc.media.handleMessageMedia({ accountId: 1, chatId: 10, chatKind: 'private', messageKind: 'photo' }, r.mediaIds)
    await svc.media.idle()
    // A profile photo that (before this fix) got the message photo's bytes.
    svc.merge.observeUser(1, live, { userId: 10, userType: 'regular', firstName: 'A', photo: { role: 'main', kind: 'profile_photo', tgUniqueId: 'avatar', tgFileId: 2 } })
    const avatarId = (svc.db.prepare('SELECT photo_media_id id FROM users WHERE user_id = 10').get() as { id: number }).id
    const msgSha = (svc.db.prepare('SELECT sha256 FROM media WHERE id = ?').get(r.mediaIds[0]) as { sha256: Buffer }).sha256
    svc.db.prepare("UPDATE media SET state = 'stored', sha256 = ?, ext = 'jpg', verified = 0 WHERE id = ?").run(msgSha, avatarId)

    svc.media.handleIdentityPhoto(1, avatarId, true)
    await svc.media.idle()
    const fixed = svc.db.prepare('SELECT verified FROM media WHERE id = ?').get(avatarId)
    expect(fixed).toEqual({ verified: 1 })
    expect(fs.readFileSync(svc.media.filePath(avatarId)!.path, 'utf8')).toBe('REAL-AVATAR')
    // The message photo's file (shared bytes) is untouched.
    expect(fs.readFileSync(svc.media.filePath(r.mediaIds[0]!)!.path, 'utf8')).toBe('MESSAGE-PHOTO')
  })

  it('a mismatched download is rejected, a stale reference waits', async () => {
    const { svc, live } = setup()
    let mode: 'mismatch' | 'stale' = 'mismatch'
    svc.media.attach(1, {
      async download(ref) {
        if (mode === 'mismatch') throw new FileMismatchError(ref.uniqueId ?? '', 'someone-else')
        throw new StaleFileRefError(ref.mediaId)
      },
      async deleteLocal() {},
    })
    const add = (i: number) => {
      const r = svc.merge.upsertMessage(1, live, { chatId: 10, messageId: i, date: i, isOutgoing: false, kind: 'photo', text: null, media: [photo(i, `u${i}`)] })
      svc.media.handleMessageMedia({ accountId: 1, chatId: 10, chatKind: 'private', messageKind: 'photo' }, r.mediaIds)
      return r.mediaIds[0]!
    }
    const a = add(1)
    await svc.media.idle()
    mode = 'stale'
    const b = add(2)
    await svc.media.idle()
    const st = (id: number) => (svc.db.prepare('SELECT state FROM media WHERE id = ?').get(id) as { state: string }).state
    expect(st(a)).toBe('failed')
    expect(st(b)).toBe('pending')
    expect(svc.media.filePath(a)).toBeNull()
  })

  it('records which tdlib session issued a file id', () => {
    const { svc, live } = setup()
    svc.merge.setFileSession(1, 'session-A')
    svc.merge.upsertMessage(1, live, { chatId: 10, messageId: 1, date: 1, isOutgoing: false, kind: 'photo', text: null, media: [{ ...photo(5, 'x'), tgRemoteId: 'REMOTE' }] })
    expect(svc.db.prepare('SELECT tg_file_id, session_id, tg_remote_id FROM media_tg').get()).toEqual({ tg_file_id: 5, session_id: 'session-A', tg_remote_id: 'REMOTE' })
  })
})
