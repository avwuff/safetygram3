import fs from 'node:fs'
import path from 'node:path'
import type * as Td from 'tdlib-types'
import { describe, expect, it } from 'vitest'
import { Queries } from '../src/api/queries.ts'
import { parseHtmlPage } from '../src/import/tghtml.ts'
import { convertExportMessage } from '../src/import/tgjson.ts'
import type { TdFileOps } from '../src/media/service.ts'
import { normalizeMessage } from '../src/telegram/normalize.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { fakeClock, tempDir, testServices } from './helpers.ts'

/* Group and profile photo history: kept files, service messages, importers, and the API. */

const G = -100555
const td = serverToTdMessageId

const tdFile = (id: number, uniq: string, size = 1000): Td.file =>
  ({
    _: 'file',
    id,
    size,
    expected_size: size,
    local: { _: 'localFile', path: '', is_downloading_completed: false },
    remote: { _: 'remoteFile', id: `r${id}`, unique_id: uniq },
  }) as unknown as Td.file

function fakeOps(contents: Record<number, string>): TdFileOps {
  const dir = tempDir('sg-td-')
  return {
    async download({ fileId }) {
      if (!(fileId in contents)) return null
      const p = path.join(dir, `f${fileId}`)
      fs.writeFileSync(p, contents[fileId]!)
      return { path: p, fileId }
    },
    async deleteLocal() {},
  }
}

const chatPhoto = (fileId: number, uniq: string) => ({ role: 'main' as const, kind: 'chat_photo', tgUniqueId: uniq, tgFileId: fileId })
const profilePhoto = (fileId: number, uniq: string) => ({ role: 'main' as const, kind: 'profile_photo', tgUniqueId: uniq, tgFileId: fileId })

describe('group photo service messages', () => {
  it('a live "changed the group photo" message carries the new photo (largest size)', () => {
    const m = {
      _: 'message',
      id: td(5),
      chat_id: G,
      sender_id: { _: 'messageSenderUser', user_id: 41 },
      is_outgoing: false,
      date: 1_700_000_000,
      edit_date: 0,
      media_album_id: '0',
      content: {
        _: 'messageChatChangePhoto',
        photo: {
          _: 'chatPhoto',
          id: '1',
          added_date: 1_700_000_000,
          sizes: [
            { _: 'photoSize', type: 'a', width: 160, height: 160, photo: tdFile(1, 'small') },
            { _: 'photoSize', type: 'c', width: 640, height: 640, photo: tdFile(2, 'big') },
          ],
        },
      },
    } as unknown as Td.message
    const r = normalizeMessage(m)
    expect(r).toMatchObject({ kind: 'service', text: 'changed the chat photo', extra: { type: 'messageChatChangePhoto' } })
    expect(r.media).toEqual([expect.objectContaining({ role: 'main', kind: 'chat_photo', tgUniqueId: 'big', tgFileId: 2, width: 640 })])
  })

  it('Telegram JSON export: edit_group_photo links the photo file', () => {
    const dir = tempDir('sg-export-')
    fs.mkdirSync(path.join(dir, 'photos'))
    fs.writeFileSync(path.join(dir, 'photos', 'photo_3.jpg'), 'synthetic-group-photo')
    const m = convertExportMessage(
      { id: 3, type: 'service', date_unixtime: '1600000000', actor: 'Ann', actor_id: 'user41', action: 'edit_group_photo', photo: 'photos/photo_3.jpg', width: 640, height: 640, text: '' },
      -3003,
      1,
      dir,
    )!
    expect(m.rec).toMatchObject({ kind: 'service', senderUserId: 41, extra: { type: 'edit_group_photo' } })
    expect(m.rec.media).toEqual([expect.objectContaining({ role: 'main', kind: 'chat_photo', width: 640, localPath: path.join(dir, 'photos', 'photo_3.jpg') })])
    const del = convertExportMessage({ id: 4, type: 'service', date_unixtime: '1600000100', actor: 'Ann', actor_id: 'user41', action: 'delete_group_photo', text: '' }, -3003, 1, dir)!
    expect(del.rec).toMatchObject({ kind: 'service', extra: { type: 'delete_group_photo' }, media: [] })
  })

  it('Telegram HTML export: the photo linked from a service message', () => {
    const dir = tempDir('sg-html-')
    fs.mkdirSync(path.join(dir, 'photos'))
    fs.writeFileSync(path.join(dir, 'photos', 'photo_1@01-01-2021_10-00-00.jpg'), 'synthetic-group-photo')
    const html = `<html><body><div class="page_header"><div class="content"><div class="text bold">Hikers</div></div></div><div class="history">
      <div class="message default clearfix" id="message1"><div class="body"><div class="pull_right date details" title="01.01.2021 10:00:00 UTC+00:00">10:00</div>
        <div class="from_name">Ann</div><div class="text">hello</div></div></div>
      <div class="message service" id="message2"><div class="body details">Ann changed group photo</div>
        <div class="userpic_wrap"><a class="userpic_link" href="photos/photo_1@01-01-2021_10-00-00.jpg"><img class="userpic" src="photos/photo_1@01-01-2021_10-00-00_thumb.jpg" style="width: 60px; height: 60px"></a></div></div>
      <div class="message service" id="message3"><div class="body details">Ann removed group photo</div></div>
      <div class="message service" id="message4"><div class="body details">Ann pinned a message</div></div>
    </div></body></html>`
    const p = parseHtmlPage(html, dir)
    const byId = new Map(p.messages.map((m) => [m.serverId, m]))
    expect(byId.get(2)).toMatchObject({ service: true, extra: { type: 'edit_group_photo' }, date: 1609495200 })
    expect(byId.get(2)!.media).toEqual([expect.objectContaining({ role: 'main', kind: 'chat_photo', localPath: path.join(dir, 'photos', 'photo_1@01-01-2021_10-00-00.jpg') })])
    expect(byId.get(3)).toMatchObject({ extra: { type: 'delete_group_photo' }, media: [] })
    expect(byId.get(4)).toMatchObject({ extra: null, media: [] })
  })
})

describe('avatar history', () => {
  it('a new group photo from a service message is kept regardless of the media policy', async () => {
    const svc = testServices({ clock: fakeClock() })
    const live = svc.merge.liveSource(1)
    svc.merge.observeChat(1, live, { chatId: G, kind: 'supergroup', title: 'Hikers' })
    // ('chat_photo' is no kind a media policy can list: without the rule it would be skipped.)
    svc.media.attach(1, fakeOps({ 7: 'NEW-GROUP-PHOTO' }))
    const r = svc.merge.upsertMessage(1, live, {
      chatId: G,
      messageId: td(1),
      date: 1_700_000_000,
      senderUserId: 41,
      isOutgoing: false,
      kind: 'service',
      text: 'changed the chat photo',
      extra: { type: 'messageChatChangePhoto' },
      media: [chatPhoto(7, 'gp7')],
    })
    svc.media.handleMessageMedia({ accountId: 1, chatId: G, chatKind: 'supergroup', messageKind: 'service' }, r.mediaIds)
    await svc.media.idle()
    expect(svc.db.prepare('SELECT state, pinned, purge_after FROM media WHERE id = ?').get(r.mediaIds[0])).toEqual({ state: 'stored', pinned: 1, purge_after: null })
  })

  it('earlier profile photos stay stored and pinned, and each change is in the profile history', async () => {
    const clock = fakeClock(1_700_000_000_000)
    const svc = testServices({ clock })
    const live = svc.merge.liveSource(1)
    svc.media.attach(1, fakeOps({ 1: 'FIRST-AVATAR', 2: 'SECOND-AVATAR' }))
    const see = (photo: ReturnType<typeof profilePhoto> | null) => {
      svc.merge.observeUser(1, live, { userId: 50, userType: 'regular', firstName: 'Cleo', photo })
      const id = (svc.db.prepare('SELECT photo_media_id id FROM users WHERE user_id = 50').get() as { id: number | null }).id
      if (photo && id) svc.media.handleIdentityPhoto(1, id, true)
      clock.advance(60_000)
      return id
    }
    const first = see(profilePhoto(1, 'av1'))!
    await svc.media.idle()
    const second = see(profilePhoto(2, 'av2'))!
    await svc.media.idle()
    see(null) // photo removed
    expect(second).not.toBe(first)
    for (const id of [first, second]) {
      expect(svc.db.prepare('SELECT state, pinned FROM media WHERE id = ?').get(id)).toEqual({ state: 'stored', pinned: 1 })
    }
    // The person keeps showing their last photo; the history has every change, newest first.
    const u = new Queries(svc.db, svc.dir, svc.settings).user(50)!
    expect(u.identity.photoMediaId).toBe(second)
    expect(u.snapshots.map((s) => [s.observedAt, s.photoMediaId])).toEqual([
      [1_700_000_120_000, null],
      [1_700_000_060_000, second],
      [1_700_000_000_000, first],
    ])
  })

  it('chat info lists photo changes: observed ones and those announced in the chat', () => {
    const svc = testServices()
    const live = svc.merge.liveSource(1)
    svc.merge.observeUser(1, live, { userId: 41, userType: 'regular', firstName: 'Ann' })
    svc.merge.observeChat(1, live, { chatId: G, kind: 'supergroup', title: 'Hikers', photo: chatPhoto(1, 'cp1') }, 1_600_000_000_000)
    svc.merge.observeChat(1, live, { chatId: G, kind: 'supergroup', title: 'Hikers', photo: chatPhoto(2, 'cp2') }, 1_650_000_000_000)
    svc.merge.observeChat(1, live, { chatId: G, kind: 'supergroup', photo: null }, 1_700_000_000_000)
    const service = (n: number, date: number, type: string, media: ReturnType<typeof chatPhoto>[] = []) =>
      svc.merge.upsertMessage(1, live, { chatId: G, messageId: td(n), date, senderUserId: 41, isOutgoing: false, kind: 'service', text: type, extra: { type }, media })
    const set = service(1, 1_650_000_000, 'messageChatChangePhoto', [chatPhoto(3, 'msg-photo')])
    service(2, 1_700_000_000, 'messageChatDeletePhoto')
    service(3, 1_600_000_000, 'edit_group_photo')

    const info = new Queries(svc.db, svc.dir, svc.settings).chatInfo(1, G)!
    const ids = (u: string) => (svc.db.prepare('SELECT id FROM media WHERE tg_unique_id = ?').get(u) as { id: number }).id
    expect(info.titles.map((t) => [t.observedAt, t.title, t.photoMediaId])).toEqual([
      [1_600_000_000_000, 'Hikers', ids('cp1')],
      [1_650_000_000_000, 'Hikers', ids('cp2')],
      [1_700_000_000_000, 'Hikers', null],
    ])
    expect(info.photoChanges).toEqual([
      { date: 1_600_000_000, removed: false, photoMediaId: null, by: expect.objectContaining({ userId: 41 }) },
      { date: 1_650_000_000, removed: false, photoMediaId: set.mediaIds[0], by: expect.objectContaining({ userId: 41 }) },
      { date: 1_700_000_000, removed: true, photoMediaId: null, by: expect.objectContaining({ userId: 41 }) },
    ])
    // A notice with a photo isn't a message "with media".
    expect(info.stats.withMedia).toBe(0)
  })
})
