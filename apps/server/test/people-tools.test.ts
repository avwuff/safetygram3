import { describe, expect, it } from 'vitest'
import { buildServer } from '../src/api/server.ts'
import { Consolidator, isSyntheticUser } from '../src/ingest/consolidate.ts'
import { PeopleTools } from '../src/ingest/people-tools.ts'
import type { MessageRecord } from '../src/ingest/types.ts'
import { SYNTHETIC_CHAT_BASE, SYNTHETIC_USER_BASE } from '../src/import/util.ts'
import { AccountManager } from '../src/telegram/manager.ts'
import { serverToTdMessageId, similarNames } from '../src/util.ts'
import { importSource, testServices } from './helpers.ts'

const T0 = 1_700_000_000
const msg = (chatId: number, n: number, over: Partial<MessageRecord> = {}): MessageRecord => ({
  chatId,
  messageId: serverToTdMessageId(n),
  date: T0 + n * 60,
  senderUserId: chatId,
  isOutgoing: false,
  kind: 'text',
  text: `message number ${n} here`,
  media: [],
  ...over,
})

function setup() {
  const svc = testServices()
  const live = svc.merge.liveSource(1)
  const imp = importSource(svc.db)
  const c = new Consolidator(svc.db, svc.merge)
  return { svc, live, imp, c, tools: new PeopleTools(svc.db, c) }
}

describe('restoring names of deleted accounts', () => {
  it('lists deleted accounts showing no name whose history has one, and restores it', () => {
    const { svc, live, tools } = setup()
    svc.merge.observeUser(1, live, { userId: 100, userType: 'regular', firstName: 'Alice', lastName: 'Old' }, (T0 + 1) * 1000)
    svc.merge.observeUser(1, live, { userId: 100, userType: 'regular', firstName: 'Alice', lastName: 'Newer' }, (T0 + 2) * 1000)
    svc.merge.observeUser(1, live, { userId: 100, userType: 'deleted' }, (T0 + 3) * 1000)
    svc.merge.upsertMessage(1, live, { ...msg(100, 1), chatId: 100 })
    // Older data where a "Deleted Account" observation cleared the name.
    svc.db.prepare('UPDATE users SET first_name = NULL, last_name = NULL WHERE user_id = 100').run()
    // Named by the user: left alone.
    svc.merge.observeUser(1, live, { userId: 101, userType: 'regular', firstName: 'Bo' })
    svc.merge.observeUser(1, live, { userId: 101, userType: 'deleted' })
    svc.db.prepare("UPDATE users SET first_name = NULL, custom_name = 'Mine' WHERE user_id = 101").run()

    const list = tools.nameRecoveries()
    expect(list.map((r) => [r.person.userId, r.name, r.otherNames])).toEqual([[100, 'Alice Newer', ['Alice Old']]])
    expect(list[0]!.person.displayName).toBe('User 100')
    expect(tools.restoreNames([100, 101])).toBe(1)
    expect(svc.dir.identity(100)!.displayName).toBe('Alice Newer')
    expect(svc.dir.identity(100)!.deletedAt).not.toBeNull()
    expect(tools.nameRecoveries()).toEqual([])
  })

  it('a "Deleted Account" placeholder from another source no longer clears a known name', () => {
    const { svc, live, imp } = setup()
    svc.merge.observeUser(1, live, { userId: 100, userType: 'regular', firstName: 'Alice' }, (T0 + 1) * 1000)
    svc.merge.observeUser(2, imp, { userId: 100, userType: 'regular', firstName: 'Deleted Account' }, (T0 + 9) * 1000)
    expect(svc.dir.identity(100)!.displayName).toBe('Alice')
  })
})

describe('finding one person split across records', () => {
  const PH = SYNTHETIC_USER_BASE + 5 // placeholder from an HTML import

  function seeded() {
    const s = setup()
    const { svc, live, imp } = s
    // Same username: deleted old account and the person's current one.
    svc.merge.observeUser(1, live, { userId: 200, userType: 'regular', firstName: 'Ember', username: 'rustyfox' })
    svc.merge.observeChat(1, live, { chatId: 200, kind: 'private', peerUserId: 200 })
    svc.merge.observeUser(1, live, { userId: 201, userType: 'regular', firstName: 'Rusty', username: 'RustyFox' }, (T0 - 100) * 1000)
    svc.merge.observeUser(1, live, { userId: 201, userType: 'deleted' })
    svc.merge.upsertMessage(1, live, { ...msg(-50, 1), senderUserId: 201 })
    // Name only: an import placeholder and a live account.
    svc.merge.observeUser(1, imp, { userId: PH, userType: 'regular', firstName: 'Bentley Fox' })
    svc.merge.upsertMessage(1, imp, { ...msg(-50, 2), senderUserId: PH })
    svc.merge.observeUser(1, live, { userId: 300, userType: 'regular', firstName: 'Bentley', lastName: 'Fox' })
    svc.merge.observeChat(1, live, { chatId: 300, kind: 'private', peerUserId: 300 })
    // Messages in common: a nameless import person's chat repeats a live chat.
    svc.merge.observeUser(1, imp, { userId: PH + 1, userType: 'regular', firstName: 'Mystery' })
    svc.merge.observeChat(1, imp, { chatId: PH + 1, kind: 'private', peerUserId: PH + 1 })
    svc.merge.observeUser(1, live, { userId: 400, userType: 'regular', firstName: 'Quinn' })
    svc.merge.observeChat(1, live, { chatId: 400, kind: 'private', peerUserId: 400 })
    for (const n of [1, 2, 3, 4]) {
      svc.merge.upsertMessage(1, live, msg(400, n, { text: `we talked about the lighthouse ${n}` }))
      svc.merge.upsertMessage(1, imp, msg(PH + 1, n, { text: n === 2 ? 'an edited version' : `we talked about the lighthouse ${n}` }))
    }
    // Two live accounts with one name: two people, never suggested.
    svc.merge.observeUser(1, live, { userId: 500, userType: 'regular', firstName: 'Sam Smith' })
    svc.merge.observeChat(1, live, { chatId: 500, kind: 'private', peerUserId: 500 })
    svc.merge.observeUser(1, live, { userId: 501, userType: 'regular', firstName: 'Sam', lastName: 'Smith' })
    svc.merge.observeChat(1, live, { chatId: 501, kind: 'private', peerUserId: 501 })
    return s
  }

  it('suggests merges with evidence, strongest first', () => {
    const { tools } = seeded()
    const d = tools.duplicates()
    const pairs = d.map((x) => [x.from.userId, x.into.userId, x.strong, x.evidence.map((e) => `${e.kind}:${e.detail}`)])
    expect(pairs).toEqual([
      [PH + 1, 400, true, ['messages:4 messages in common']],
      [201, 200, true, ['username:@rustyfox']],
      [PH, 300, false, ['name:Bentley Fox']],
    ])
    expect(d.every((x) => !x.swappable)).toBe(true)
  })

  it('"not the same person" hides a pair; merging resolves it', () => {
    const { tools, c, svc } = seeded()
    tools.dismiss(300, PH)
    c.mergeUsers(201, 200)
    expect(tools.duplicates().map((x) => x.from.userId)).toEqual([PH + 1])
    c.mergeUsers(PH + 1, 400)
    expect(tools.duplicates()).toEqual([])
    // The two chats with Quinn became one, without doubling the repeated messages.
    expect(svc.db.prepare('SELECT count(*) AS n FROM messages WHERE account_id = 1 AND chat_id = 400').get()).toEqual({ n: 4 })
  })

  it('"messages in common" means the same message ids at the same moment, whatever the text', () => {
    const { svc, live, imp, tools } = setup()
    const person = (id: number, src: number, name: string) => {
      svc.merge.observeUser(1, src, { userId: id, userType: 'regular', firstName: name })
      svc.merge.observeChat(1, src, { chatId: id, kind: 'private', peerUserId: id })
    }
    const say = (src: number, chatId: number, id: number, text: string, date: number) =>
      svc.merge.upsertMessage(1, src, msg(chatId, id, { text, date }))
    const evidence = (a: number, b: number) =>
      tools
        .duplicates()
        .filter((d) => [d.from.userId, d.into.userId].sort().join() === [a, b].sort().join())
        .flatMap((d) => d.evidence.map((e) => e.detail))
    const texts = ['ok', 'thanks!', 'shall we meet at the station', 'did you see the game last night']

    // Same texts at the same moments but different ids: two conversations.
    person(600, live, 'Pat')
    person(PH + 10, imp, 'Somebody')
    texts.forEach((t, i) => (say(live, 600, 100 + i, t, T0 + i * 60), say(imp, PH + 10, 200 + i, t, T0 + i * 60)))
    expect(evidence(600, PH + 10)).toEqual([])

    // An old HTML export in local time: the same messages, all one hour off; texts may differ (edits).
    person(700, live, 'Robin')
    person(PH + 11, imp, 'Robin R')
    texts.forEach((t, i) => (say(live, 700, 300 + i, t, T0 + i * 60), say(imp, PH + 11, 300 + i, `${t} (edited)`, T0 + i * 60 + 3_600)))
    expect(evidence(700, PH + 11)).toEqual(['4 messages in common'])

    // Same ids, but the dates don't line up with one shift: not trusted.
    person(800, live, 'Kim')
    person(PH + 12, imp, 'Kimberly')
    texts.forEach((t, i) => (say(live, 800, 400 + i, t, T0 + i * 60), say(imp, PH + 12, 400 + i, t, T0 + i * 60 + (i + 1) * 3_600)))
    expect(evidence(800, PH + 12)).toEqual([])
  })

  it('a two-person chat an import made a group of is named after the other person', () => {
    const { svc, live, imp, tools, c } = setup()
    svc.db.prepare('UPDATE accounts SET tg_user_id = 1 WHERE account_id = 1').run()
    svc.merge.observeUser(1, live, { userId: 1, userType: 'regular', firstName: 'Me' })
    svc.merge.observeUser(1, live, { userId: 900, userType: 'regular', firstName: 'Jamie', lastName: 'Lee' })
    svc.merge.observeChat(1, live, { chatId: 900, kind: 'private', peerUserId: 900 })
    svc.merge.upsertMessage(1, live, msg(900, 1, { senderUserId: 900 }))
    // The export called the chat "Jamie Lee", but Jamie's messages "J".
    const G = SYNTHETIC_CHAT_BASE - 77
    svc.merge.observeChat(1, imp, { chatId: G, kind: 'basic_group', title: 'Jamie Lee' })
    svc.merge.observeUser(1, imp, { userId: PH + 20, userType: 'regular', firstName: 'J' })
    svc.merge.upsertMessage(1, imp, msg(G, 50, { senderUserId: PH + 20 }))
    svc.merge.upsertMessage(1, imp, msg(G, 51, { senderUserId: 1, isOutgoing: true }))
    // A third person: a real group, not suggested.
    const G2 = SYNTHETIC_CHAT_BASE - 78
    svc.merge.observeChat(1, imp, { chatId: G2, kind: 'basic_group', title: 'Jamie Lee' })
    for (const [i, u] of [PH + 21, PH + 22].entries()) {
      svc.merge.observeUser(1, imp, { userId: u, userType: 'regular', firstName: `K${i}` })
      svc.merge.upsertMessage(1, imp, msg(G2, 60 + i, { senderUserId: u }))
    }
    svc.merge.upsertMessage(1, imp, msg(G2, 62, { senderUserId: 1, isOutgoing: true }))

    const d = tools.duplicates()
    expect(d.map((x) => [x.from.userId, x.into.userId, x.strong, x.evidence.map((e) => `${e.kind}:${e.detail}`)])).toEqual([[PH + 20, 900, false, ['chat:Jamie Lee']]])
    // Merged: the made-up group is the personal chat with Jamie.
    c.mergeUsers(PH + 20, 900)
    expect(svc.db.prepare('SELECT count(*) AS n FROM messages WHERE account_id = 1 AND chat_id = 900').get()).toEqual({ n: 3 })
    expect(svc.db.prepare('SELECT count(*) AS n FROM chats WHERE chat_id = ?').get(G)).toEqual({ n: 0 })
    expect(tools.duplicates()).toEqual([])
  })

  it('works through the API', async () => {
    const { svc } = seeded()
    const app = await buildServer({ svc, accounts: new AccountManager(svc) })
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'long enough pw' } })
    const cookie = String(res.headers['set-cookie']).split(';')[0]!
    const call = (method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } })
    const ids = async () => (await call('GET', '/api/tools/duplicates')).json().map((d: { from: { userId: number } }) => d.from.userId)
    expect(await ids()).toEqual([PH + 1, 201, PH])
    expect((await call('POST', '/api/tools/duplicates/dismiss', { a: PH, b: 300 })).statusCode).toBe(200)
    expect((await call('POST', '/api/users/201/merge', { into: 200 })).statusCode).toBe(200)
    expect(await ids()).toEqual([PH + 1])
    expect((await call('GET', '/api/tools/deleted-names')).json()).toEqual([])
    expect((await call('POST', '/api/tools/deleted-names', { userIds: [1] })).json()).toEqual({ restored: 0 })
    await app.close()
  })
})

describe('groups from an import that are private chats', () => {
  const G = (n: number) => SYNTHETIC_CHAT_BASE - 200 - n
  const P = (n: number) => SYNTHETIC_USER_BASE + 200 + n
  function scene() {
    const s = setup()
    const { svc, live, imp } = s
    svc.db.prepare('UPDATE accounts SET tg_user_id = 1 WHERE account_id = 1').run()
    svc.merge.observeUser(1, live, { userId: 1, userType: 'regular', firstName: 'Me' })
    let n = 1000
    const group = (chatId: number, title: string, senders: [userId: number, name: string | null, mine?: boolean, service?: boolean][], source = imp) => {
      svc.merge.observeChat(1, source, { chatId, kind: 'basic_group', title })
      for (const [u, name, mine, service] of senders) {
        if (name !== null) svc.merge.observeUser(1, source, { userId: u, userType: isSyntheticUser(u) ? 'unknown' : 'regular', firstName: name })
        svc.merge.upsertMessage(1, source, msg(chatId, n++, { senderUserId: u, isOutgoing: !!mine, ...(service ? { kind: 'service', text: 'joined' } : {}) }))
      }
    }
    // Dana under two similar names: one person.
    // (The record named like the chat is kept, though the other has more messages.)
    group(G(1), 'Dana Smith', [[1, null, true], [P(2), 'Dana S.'], [P(2), null], [P(1), 'Dana Smith']])
    // Two different people: a group.
    group(G(2), 'Book Club', [[1, null, true], [P(3), 'Erin'], [P(4), 'Frank']])
    // Nothing known to be the account.
    group(G(3), 'Kim Park', [[P(5), 'Kim'], [P(6), 'Kim Park']])
    // Only the account speaks: nothing says who else is in it.
    group(G(4), 'Lone Chat', [[1, null, true], [1, null, true], [1, null, true]])
    // Too few messages from the other person (a service message doesn't count).
    group(G(7), 'Ada', [[1, null, true], [P(9), 'Ada'], [P(9), null], [P(9), null, false, true]])
    // A third person seen, if only in a service message: a group.
    group(G(8), 'Ben', [[1, null, true], [P(10), 'Ben'], [P(10), null], [P(10), null], [P(11), 'Cleo', false, true]])
    // Mia: listed.
    group(G(9), 'Mia', [[1, null, true], [P(12), 'Mia'], [P(12), null], [P(12), null]])
    // A real Telegram group id.
    group(-500, 'Real Group', [[1, null, true], [P(7), 'Ola']], live)
    // Two Telegram accounts with similar names: different people.
    group(G(5), 'Sam Lee', [[1, null, true], [700, 'Sam'], [701, 'Sam Lee']])
    // Jamie, who has a private chat already.
    svc.merge.observeUser(1, live, { userId: 900, userType: 'regular', firstName: 'Jamie', lastName: 'Lee' })
    svc.merge.observeChat(1, live, { chatId: 900, kind: 'private', peerUserId: 900 })
    svc.merge.upsertMessage(1, live, msg(900, 1, { senderUserId: 900 }))
    group(G(6), 'Jamie Lee', [[1, null, true], [900, null], [P(8), 'Jamie'], [P(8), null]])
    return s
  }
  const count = (svc: ReturnType<typeof setup>['svc'], chatId: number) =>
    (svc.db.prepare('SELECT count(*) AS n FROM messages WHERE account_id = 1 AND chat_id = ?').get(chatId) as { n: number }).n

  it('similar names', () => {
    for (const [a, b] of [
      ['Dana Smith', 'dana smith 🦊'],
      ['Dana', 'Dana Smith'],
      ['Dana S.', 'Dana Smith'],
      ['Jon Smith', 'John Smith'],
    ])
      expect(similarNames(a!, b!)).toBe(true)
    for (const [a, b] of [
      ['Erin', 'Frank'],
      ['Dan', 'Dana Smith'],
      ['Dana Smith', 'Dana Jones'],
      ['', 'Dana'],
    ])
      expect(similarNames(a!, b!)).toBe(false)
  })

  it('lists groups with only the account and one other person, who sent a few messages', () => {
    const { tools } = scene()
    const list = tools.groupsToPrivate()
    expect(list.map((g) => g.chatId).sort()).toEqual([G(1), G(6), G(9)].sort())
    expect(list.find((g) => g.chatId === G(1))).toMatchObject({ title: 'Dana Smith', ownMessages: 1, messageCount: 4, peer: { userId: P(1) }, privateChatId: null })
    expect(list.find((g) => g.chatId === G(1))!.alsoAs.map((p) => p.userId)).toEqual([P(2)])
    expect(list.find((g) => g.chatId === G(6))).toMatchObject({ peer: { userId: 900 }, privateChatId: 900 })
  })

  it('makes one the private chat with the other person', () => {
    const { svc, c, tools } = scene()
    const r = c.groupToPrivate(1, G(1))
    expect(r).toMatchObject({ chatId: P(1), peerUserId: P(1), people: 1 })
    expect(svc.db.prepare('SELECT kind, peer_user_id FROM chats WHERE account_id = 1 AND chat_id = ?').get(P(1))).toEqual({ kind: 'private', peer_user_id: P(1) })
    expect(count(svc, P(1))).toBe(4)
    expect(svc.merge.userId(P(2))).toBe(P(1))
    expect(svc.merge.chatId(1, G(1))).toBe(P(1))
    expect(tools.groupsToPrivate().map((g) => g.chatId)).not.toContain(G(1))
    expect(() => c.groupToPrivate(1, G(2))).toThrow(/not a group from an import/)
  })

  it('merges into the private chat that exists', () => {
    const { svc, c } = scene()
    expect(c.groupToPrivate(1, G(6))).toMatchObject({ chatId: 900, peerUserId: 900, people: 1 })
    expect(count(svc, 900)).toBe(5)
    expect(svc.merge.userId(P(8))).toBe(900)
    expect(svc.db.prepare('SELECT count(*) AS n FROM chats WHERE chat_id = ?').get(G(6))).toEqual({ n: 0 })
  })

  it('"Keep as group" stops suggesting a chat', () => {
    const { svc, c, tools } = scene()
    c.keepGroup(1, G(9))
    expect(tools.groupsToPrivate().map((g) => g.chatId)).not.toContain(G(9))
    expect(() => c.groupToPrivate(1, G(9))).toThrow(/not a group from an import/)
    expect(svc.db.prepare('SELECT kind FROM chats WHERE account_id = 1 AND chat_id = ?').get(G(9))).toEqual({ kind: 'basic_group' })
    for (const g of [G(4), G(7), G(8)]) expect(() => c.groupToPrivate(1, g)).toThrow(/not a group from an import/)
  })

  it('works through the API', async () => {
    const { svc } = scene()
    const app = await buildServer({ svc, accounts: new AccountManager(svc) })
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'long enough pw' } })
    const cookie = String(res.headers['set-cookie']).split(';')[0]!
    const call = (method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } })
    expect((await call('GET', '/api/tools/groups-to-private')).json()).toHaveLength(3)
    const ok = await call('POST', '/api/tools/groups-to-private', { accountId: 1, chatId: G(1) })
    expect(ok.json()).toMatchObject({ accountId: 1, chatId: P(1), people: 1 })
    expect((await call('POST', '/api/tools/groups-to-private', { accountId: 1, chatId: G(2) })).statusCode).toBe(400)
    expect((await call('GET', '/api/tools/groups-to-private')).json()).toHaveLength(2)
    expect((await call('POST', '/api/tools/groups-to-private/keep', { accountId: 1, chatId: G(9) })).json()).toEqual({ ok: true })
    expect((await call('GET', '/api/tools/groups-to-private')).json()).toHaveLength(1)
    await app.close()
  })
})
