import { describe, expect, it } from 'vitest'
import { Queries } from '../src/api/queries.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { testServices } from './helpers.ts'

const ZOE = 1001
const GROUP = -100500
const T0 = 1_700_000_000

function seeded() {
  const svc = testServices()
  const live = svc.merge.liveSource(1)
  svc.merge.observeUser(1, live, { userId: ZOE, userType: 'regular', firstName: 'Zoë' })
  svc.merge.observeChat(1, live, { chatId: ZOE, kind: 'private', peerUserId: ZOE })
  svc.merge.observeChat(1, live, { chatId: GROUP, kind: 'supergroup', title: 'Hikers' })
  let n = 0
  const send = (chatId: number, date: number, outgoing: boolean, kind: string, mediaKind = kind) => {
    const id = ++n
    svc.merge.upsertMessage(1, live, {
      chatId,
      messageId: serverToTdMessageId(id),
      date,
      senderUserId: outgoing ? null : ZOE,
      isOutgoing: outgoing,
      kind,
      text: null,
      media: mediaKind ? [{ role: 'main', kind: mediaKind, tgUniqueId: `u${id}` }] : [],
    })
  }
  send(ZOE, T0, false, 'photo')
  send(ZOE, T0 + 10, true, 'photo')
  send(GROUP, T0 + 20, false, 'video')
  send(GROUP, T0 + 30, false, 'animation')
  send(ZOE, T0 + 40, false, 'video_note')
  send(ZOE, T0 + 50, false, 'document') // not shown
  send(ZOE, T0 + 60, false, 'text', '') // no media
  send(ZOE, T0 + 70, false, 'photo') // its file is not saved
  svc.db.prepare("UPDATE media SET state = 'stored' WHERE tg_unique_id <> 'u8'").run()
  return svc
}

describe('Media page', () => {
  const svc = seeded()
  const q = new Queries(svc.db, svc.dir, svc.settings)
  const dates = (r: { items: { message: { date: number } }[] }) => r.items.map((i) => i.message.date - T0)
  const all = ['photo', 'video', 'gif'] as const

  it('lists saved photos, videos and GIFs newest first', () => {
    const r = q.mediaBrowse({ types: [...all] })
    expect(dates(r)).toEqual([40, 30, 20, 10, 0])
    expect(r.more).toBe(false)
    expect(r.items[2]!.chatTitle).toBe('Hikers')
  })

  it('filters by type, private chats and who sent it', () => {
    expect(dates(q.mediaBrowse({ types: ['photo'] }))).toEqual([10, 0])
    expect(dates(q.mediaBrowse({ types: ['video'] }))).toEqual([40, 20])
    expect(dates(q.mediaBrowse({ types: ['gif'] }))).toEqual([30])
    expect(dates(q.mediaBrowse({ types: [] }))).toEqual([])
    expect(dates(q.mediaBrowse({ types: [...all], privateOnly: true }))).toEqual([40, 10, 0])
    expect(dates(q.mediaBrowse({ types: [...all], withOutgoing: false }))).toEqual([40, 30, 20, 0])
    expect(dates(q.mediaBrowse({ types: [...all], accountId: 1, chatId: GROUP }))).toEqual([30, 20])
  })

  it('pages both ways from a cursor', () => {
    const first = q.mediaBrowse({ types: [...all], limit: 2 })
    expect(dates(first)).toEqual([40, 30])
    expect(first.more).toBe(true)
    const last = first.items.at(-1)!.message
    const older = q.mediaBrowse({ types: [...all], limit: 2, before: `${last.date}:${last.rowid}` })
    expect(dates(older)).toEqual([20, 10])
    // Jumping to a day: everything before the start of the next one.
    const jump = q.mediaBrowse({ types: [...all], before: `${T0 + 15}:0` })
    expect(dates(jump)).toEqual([10, 0])
    const top = jump.items[0]!.message
    const newer = q.mediaBrowse({ types: [...all], limit: 2, after: `${top.date}:${top.rowid}` })
    expect(dates(newer)).toEqual([30, 20])
    expect(newer.more).toBe(true)
  })

  it('uses the messages_visual index', () => {
    const plan = svc.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM messages m WHERE m.kind IN ('photo', 'video', 'video_note', 'animation') AND m.kind IN ('photo') ORDER BY m.date DESC, m.id DESC LIMIT 5",
      )
      .all() as { detail: string }[]
    expect(plan.map((p) => p.detail).join('\n')).toContain('messages_visual')
  })
})
