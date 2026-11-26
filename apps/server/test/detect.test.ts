import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WipeDetector } from '../src/detect/wipe.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { enableBotAlerts, flush, testServices } from './helpers.ts'

const CHAT = 4242
const PEER = 4242

function seed(svc: ReturnType<typeof testServices>, n = 5) {
  const live = svc.merge.liveSource(1)
  svc.merge.observeUser(1, live, { userId: PEER, userType: 'regular', firstName: 'Alex', lastName: 'Smith', username: 'alexs', phone: '15550001' })
  svc.merge.observeChat(1, live, { chatId: CHAT, kind: 'private', peerUserId: PEER })
  for (let i = 1; i <= n; i++) {
    svc.merge.upsertMessage(1, live, { chatId: CHAT, messageId: serverToTdMessageId(i), date: 1_700_000_000 + i, senderUserId: PEER, isOutgoing: false, kind: 'text', text: `message ${i}`, media: [] })
  }
  return live
}

describe('WipeDetector', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function make(svc: ReturnType<typeof testServices>, empty: boolean) {
    const probe = { historyIsEmpty: vi.fn(async () => empty) }
    const det = new WipeDetector(1, svc.db, svc.merge, svc.events, svc.media, probe, svc.log, { windowMs: 1000, reconcileDelayMs: 0 })
    return { det, probe }
  }

  it('burst of permanent deletions + no last message + empty history => chat wiped alert', async () => {
    const svc = testServices()
    enableBotAlerts(svc)
    seed(svc)
    const { det, probe } = make(svc, true)
    const rowids = svc.merge.markDeleted(1, CHAT, [1, 2, 3].map(serverToTdMessageId), 'live_event')
    det.onDeleted(CHAT, rowids)
    det.onLastMessageNull(CHAT)
    det.onRemovedFromMainList(CHAT)
    await vi.advanceTimersByTimeAsync(1100)
    await det.settle()
    expect(probe.historyIsEmpty).toHaveBeenCalledWith(CHAT)
    expect(svc.merge.chatCounts(1, CHAT)).toEqual({ total: 5, alive: 0 })
    const ev = svc.events.list({})
    expect(ev.map((e) => e.kind)).toEqual(['chat_wiped'])
    expect(ev[0]!.title).toBe('🚨 Chat deleted: Alex Smith')
    await vi.runAllTimersAsync()
    await flush()
    expect(svc.sent).toHaveLength(1)
    expect(JSON.parse(svc.sent[0]!.body).text).toContain('5 messages preserved')
  })

  it('last message gone but history not empty => ordinary deletion, no wipe', async () => {
    const svc = testServices()
    seed(svc)
    const { det } = make(svc, false)
    const rowids = svc.merge.markDeleted(1, CHAT, [serverToTdMessageId(5)], 'live_event')
    det.onDeleted(CHAT, rowids)
    det.onLastMessageNull(CHAT)
    await vi.advanceTimersByTimeAsync(1100)
    await det.settle()
    expect(svc.merge.chatCounts(1, CHAT)).toEqual({ total: 5, alive: 4 })
    const ev = svc.events.list({})
    expect(ev.map((e) => e.kind)).toEqual(['messages_deleted'])
    expect(ev[0]!.detail.preview).toEqual(['message 5'])
  })

  it('deletions in groups are left out of the feed and alerts unless turned on', async () => {
    const svc = testServices()
    enableBotAlerts(svc)
    const live = svc.merge.liveSource(1)
    svc.merge.observeChat(1, live, { chatId: -77, kind: 'supergroup', peerUserId: null, title: 'Big group' })
    for (const i of [1, 2])
      svc.merge.upsertMessage(1, live, { chatId: -77, messageId: serverToTdMessageId(i), date: 1_700_000_000 + i, senderUserId: PEER, isOutgoing: false, kind: 'text', text: `m${i}`, media: [] })
    const { det } = make(svc, false)
    det.onDeleted(-77, svc.merge.markDeleted(1, -77, [serverToTdMessageId(1)], 'live_event'))
    await vi.advanceTimersByTimeAsync(1100)
    await det.settle()
    expect(svc.events.list({})).toEqual([])
    await svc.events.flushDigest()
    expect(svc.sent).toHaveLength(0)
    expect(svc.merge.chatCounts(1, -77)).toEqual({ total: 2, alive: 1 }) // still marked deleted in the chat

    const g = svc.settings.getGlobal()
    svc.settings.setGlobal({ ...g, alerts: { ...g.alerts, groupMessageDeletions: true } })
    expect(svc.events.list({}).map((e) => e.kind)).toEqual(['messages_deleted'])
  })

  it('signals for chats we never logged are ignored', async () => {
    const svc = testServices()
    const { det, probe } = make(svc, true)
    det.onLastMessageNull(999)
    await vi.advanceTimersByTimeAsync(1100)
    await det.settle()
    expect(probe.historyIsEmpty).not.toHaveBeenCalled()
    expect(svc.events.list({})).toEqual([])
  })

  it('offline reconcile finds wiped personal chats', async () => {
    vi.useRealTimers()
    const svc = testServices()
    seed(svc)
    const { det } = make(svc, true)
    expect(await det.reconcile()).toBe(1)
    const [ev] = svc.events.list({})
    expect(ev!.kind).toBe('chat_wiped_offline')
    expect(svc.db.prepare('SELECT DISTINCT deleted_how FROM messages').all()).toEqual([{ deleted_how: 'chat_wipe_offline' }])
    // already wiped: nothing more to find
    expect(await det.reconcile()).toBe(0)
  })
})

describe('AccountWatcher (deleted accounts)', () => {
  it('alerts with the last known identity and pins their media', async () => {
    const svc = testServices()
    enableBotAlerts(svc)
    const live = seed(svc)
    const obs = svc.merge.observeUser(1, live, { userId: PEER, userType: 'deleted' })
    svc.watcher.onObservation(1, obs, 'live_update')
    await flush()
    const [ev] = svc.events.list({})
    expect(ev!.kind).toBe('account_deleted')
    expect(ev!.title).toBe('👻 Account deleted: Alex Smith')
    expect(ev!.detail).toMatchObject({ username: 'alexs', phone: '15550001', messages: 5 })
    const text = JSON.parse(svc.sent[0]!.body).text as string
    expect(text).toContain('@alexs')
    expect(text).toContain('5 messages logged')
    // identity preserved for display
    expect(svc.dir.chatTitle(1, CHAT)).toBe('Alex Smith (deleted account)')
  })

  it('group-only acquaintances are recorded silently by default', async () => {
    const svc = testServices()
    enableBotAlerts(svc)
    const live = svc.merge.liveSource(1)
    svc.merge.observeChat(1, live, { chatId: -77, kind: 'basic_group', title: 'Big group' })
    svc.merge.observeUser(1, live, { userId: 31, userType: 'regular', firstName: 'Stranger' })
    svc.merge.upsertMessage(1, live, { chatId: -77, messageId: 1, date: 1, senderUserId: 31, isOutgoing: false, kind: 'text', text: 'hey', media: [] })
    svc.watcher.onObservation(1, svc.merge.observeUser(1, live, { userId: 31, userType: 'deleted' }), 'live_update')
    await flush()
    expect(svc.events.list({})[0]).toMatchObject({ kind: 'account_deleted', alertedAt: null })
    expect(svc.sent).toHaveLength(0)
  })

  it('suggests a possible re-registration by phone number', () => {
    const svc = testServices()
    const live = seed(svc)
    svc.watcher.onObservation(1, svc.merge.observeUser(1, live, { userId: PEER, userType: 'deleted' }), 'live_update')
    const obs = svc.merge.observeUser(1, live, { userId: 9001, userType: 'regular', firstName: 'Alex', phone: '15550001' })
    svc.watcher.onObservation(1, obs, 'live_update')
    const ev = svc.events.list({ kind: 'possible_reregistration' })
    expect(ev).toHaveLength(1)
    expect(ev[0]!.detail).toMatchObject({ previousUserId: PEER, previousName: 'Alex Smith' })
  })

  it('sweep refreshes people we care about, least recently refreshed first', async () => {
    const svc = testServices()
    seed(svc)
    const refreshed: number[] = []
    const n = await svc.watcher.sweep(1, async (uid) => void refreshed.push(uid), { delayMs: 0 })
    expect(n).toBe(1)
    expect(refreshed).toEqual([PEER])
  })

  it('name changes of chat partners go to the feed only', async () => {
    const svc = testServices()
    enableBotAlerts(svc)
    const live = seed(svc)
    svc.watcher.onObservation(1, svc.merge.observeUser(1, live, { userId: PEER, firstName: 'Alexandra' }, Date.now() + 1000), 'live_update')
    await flush()
    expect(svc.events.list({}).map((e) => e.kind)).toEqual(['name_changed'])
    expect(svc.sent).toHaveLength(0)
  })
})
