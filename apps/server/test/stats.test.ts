import { describe, expect, it } from 'vitest'
import { StatsQueries } from '../src/api/stats.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { testServices } from './helpers.ts'

const ZOE = 1001
const BOT = 1002
const GROUP = -100500
// 2023-11-14 22:13:20 UTC
const T0 = 1_700_000_000

function seeded() {
  const svc = testServices()
  const live = svc.merge.liveSource(1)
  svc.merge.observeUser(1, live, { userId: ZOE, userType: 'regular', firstName: 'Zoë' })
  svc.merge.observeUser(1, live, { userId: BOT, userType: 'bot', firstName: 'Helper' })
  svc.merge.observeChat(1, live, { chatId: ZOE, kind: 'private', peerUserId: ZOE })
  svc.merge.observeChat(1, live, { chatId: BOT, kind: 'bot', peerUserId: BOT })
  svc.merge.observeChat(1, live, { chatId: GROUP, kind: 'supergroup', title: 'Hikers' })
  let n = 0
  const say = (chatId: number, date: number, outgoing: boolean, over: Record<string, unknown> = {}) =>
    svc.merge.upsertMessage(1, live, {
      chatId,
      messageId: serverToTdMessageId(++n),
      date,
      senderUserId: outgoing ? null : chatId > 0 ? chatId : ZOE,
      isOutgoing: outgoing,
      kind: 'text',
      text: 'hello',
      media: [],
      ...over,
    })
  // Day 1: Zoë starts, replies come a minute apart.
  say(ZOE, T0, false)
  say(ZOE, T0 + 60, true)
  say(ZOE, T0 + 180, false)
  say(ZOE, T0 + 300, true)
  // The next day (local time), you start after a long quiet.
  say(ZOE, T0 + 86_400, true)
  say(ZOE, T0 + 86_400 + 600, false, { text: 'later' })
  say(ZOE, T0 + 86_400 + 700, true, { kind: 'call', text: null, extra: { scope: 'private', video: false, outcome: 'answered', duration: 90 } })
  // A month later.
  say(ZOE, T0 + 40 * 86_400, false)
  svc.merge.markDeleted(1, ZOE, [serverToTdMessageId(3)], 'live_event')
  say(BOT, T0, true)
  say(GROUP, T0, false)
  say(GROUP, T0 + 60, true)
  return svc
}

describe('StatsQueries', () => {
  const svc = seeded()
  const stats = new StatsQueries(svc.db, svc.dir)

  it('works out a private chat: who wrote, when, who starts and how fast they answer', () => {
    const [s, ...rest] = stats.privateChats(ZOE, 0)
    expect(rest).toHaveLength(0)
    expect(s!.messages).toEqual({ you: 4, them: 4 })
    expect(s!.deleted).toEqual({ you: 0, them: 1 })
    expect(s!.characters).toEqual({ you: 15, them: 20 })
    expect(s!.conversationStarts).toEqual({ you: 1, them: 2 })
    expect(s!.medianReply).toEqual({ you: 90, them: 360 })
    expect(s!.calls).toEqual({ total: 1, answered: 1, missed: 0, video: 0, seconds: 90 })
    expect(s!.activeDays).toBe(3)
    expect(s!.busiestDay).toEqual({ day: '2023-11-14', count: 4 })
    expect(s!.longestStreak).toEqual({ days: 2, from: '2023-11-14', to: '2023-11-15' })
    expect(s!.months.map((m) => m.month)).toEqual(['2023-11', '2023-12'])
    expect(s!.hours[22]).toEqual({ you: 4, them: 4 })
  })

  it('counts hours and days in the viewer’s time zone', () => {
    const [s] = stats.privateChats(ZOE, 120)
    // 22:13 UTC is 00:13 the next day at UTC+2.
    expect(s!.hours[0]).toEqual({ you: 4, them: 4 })
    expect(s!.busiestDay!.day).toBe('2023-11-15')
  })

  it('gives the Stats page totals, chat kinds and private chats with people only', async () => {
    const o = await stats.overview(null, 0)
    expect(o.totals).toMatchObject({ messages: 11, deleted: 1, chats: 3 })
    expect(Object.fromEntries(o.chatKinds.map((k) => [k.kind, k.messages]))).toEqual({ private: 8, bot: 1, group: 2 })
    expect(o.private.chats).toBe(1)
    expect(o.private.messages).toEqual({ you: 4, them: 4 })
    expect(o.private.top[0]).toMatchObject({ chatId: ZOE, person: { userId: ZOE }, deleted: 1 })
    expect(o.private.newPerYear).toEqual([{ year: 2023, count: 1 }])
    expect(o.private.calls.total).toBe(1)
    expect(o.topChats.map((c) => c.chatId)).toEqual([GROUP])
    expect(o.months.map((m) => m.messages)).toEqual([...Array(10).fill(0), 10, 1])
    expect(o.heat[2]![22]).toBe(7)
    expect(o.messageKinds).toEqual([
      { kind: 'text', count: 10 },
      { kind: 'call', count: 1 },
    ])
  })

  it('leaves messages dated before Telegram out of the charts, and starts the months in January', async () => {
    const t = testServices()
    const live = t.merge.liveSource(1)
    t.merge.observeUser(1, live, { userId: ZOE, userType: 'regular', firstName: 'Zoë' })
    t.merge.observeChat(1, live, { chatId: ZOE, kind: 'private', peerUserId: ZOE })
    const say = (n: number, date: number) =>
      t.merge.upsertMessage(1, live, { chatId: ZOE, messageId: serverToTdMessageId(n), date, senderUserId: ZOE, isOutgoing: false, kind: 'text', text: 'hi', media: [] })
    say(1, 0)
    say(2, T0)
    const q = new StatsQueries(t.db, t.dir)
    const o = await q.overview(null, 0)
    expect(o.totals.messages).toBe(2)
    expect(o.months[0]!.month).toBe('2023-01')
    expect(o.months.at(-1)).toEqual({ month: '2023-11', messages: 1, deleted: 0 })
    expect(o.private.top[0]!.firstMessageAt).toBe(T0)
    const [s] = q.privateChats(ZOE, 0)
    expect(s!.messages.them).toBe(2)
    expect(s!.firstMessageAt).toBe(T0)
    expect(s!.months.map((m) => m.month)).toEqual(['2023-11'])
  })
})
