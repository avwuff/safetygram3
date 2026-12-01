import { describe, expect, it } from 'vitest'
import { buildServer } from '../src/api/server.ts'
import { ConsolidateError, Consolidator } from '../src/ingest/consolidate.ts'
import type { MessageRecord } from '../src/ingest/types.ts'
import { AccountManager } from '../src/telegram/manager.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { importSource, testServices } from './helpers.ts'

const ME = 42
const BOB = 5001 // the person, live
const GHOST = 7002 // a deleted account seen only in an import (no name)
const T0 = 1_700_000_000

const msg = (chatId: number, n: number, over: Partial<MessageRecord> = {}): MessageRecord => ({
  chatId,
  messageId: serverToTdMessageId(n),
  date: T0 + n * 60,
  senderUserId: chatId,
  isOutgoing: false,
  kind: 'text',
  text: `message ${n}`,
  media: [],
  ...over,
})

function setup() {
  const svc = testServices()
  const live = svc.merge.liveSource(1)
  const imp = importSource(svc.db)
  svc.merge.observeUser(1, live, { userId: BOB, userType: 'regular', firstName: 'Bob', lastName: 'Builder' })
  svc.merge.observeChat(1, live, { chatId: BOB, kind: 'private', peerUserId: BOB })
  for (const n of [10, 11, 12]) svc.merge.upsertMessage(1, live, msg(BOB, n))

  svc.merge.observeUser(1, imp, { userId: GHOST, userType: 'deleted' }, (T0 + 5000) * 1000, 'imported')
  svc.merge.observeChat(1, imp, { chatId: GHOST, kind: 'private', peerUserId: GHOST })
  svc.merge.upsertMessage(1, imp, msg(GHOST, 1))
  svc.merge.upsertMessage(1, imp, msg(GHOST, 2, { senderUserId: ME, isOutgoing: true }))
  // Message 11 again (the same message; private-chat ids are per account), deleted in that backup.
  svc.merge.upsertMessage(1, imp, msg(GHOST, 11, { text: 'message 11 (original)', deletedAt: (T0 + 4000) * 1000, deletedHow: 'imported' }))
  return { svc, live, imp, c: new Consolidator(svc.db, svc.merge) }
}

const count = (svc: ReturnType<typeof testServices>, sql: string, ...args: unknown[]) =>
  (svc.db.prepare(sql).get(...args) as { n: number }).n

describe('renaming group chats', () => {
  it('shows a name you set instead of the Telegram title, which keeps being updated, and clears it', () => {
    const { svc, c, live } = setup()
    svc.merge.observeChat(1, live, { chatId: -600, kind: 'supergroup', peerUserId: null, title: 'Climbing club' })
    c.renameChat(1, -600, '  Climbing   (old) ')
    expect(svc.dir.chatTitle(1, -600)).toBe('Climbing (old)')
    svc.merge.observeChat(1, live, { chatId: -600, kind: 'supergroup', peerUserId: null, title: 'Climbers' })
    expect(svc.dir.chatTitle(1, -600)).toBe('Climbing (old)')
    c.renameChat(1, -600, null)
    expect(svc.dir.chatTitle(1, -600)).toBe('Climbers')
    expect(() => c.renameChat(1, BOB, 'x')).toThrow(/Rename the person/)
  })
})

describe('renaming people', () => {
  it('shows a custom name instead of the Telegram one, and clears it', () => {
    const { svc, c } = setup()
    expect(svc.dir.identity(GHOST)!.displayName).toBe(`User ${GHOST}`)
    c.renameUser(GHOST, '  Old   friend ')
    expect(svc.dir.identity(GHOST)!.displayName).toBe('Old friend')
    expect(svc.dir.chatTitle(1, GHOST)).toBe('Old friend (deleted account)')
    c.renameUser(GHOST, '')
    expect(svc.dir.identity(GHOST)!.customName).toBeNull()
    expect(() => c.renameUser(99999, 'x')).toThrow(ConsolidateError)
  })

  it('keeps the custom name when the account is seen again', () => {
    const { svc, c, imp } = setup()
    c.renameUser(GHOST, 'Old friend')
    svc.merge.observeUser(1, imp, { userId: GHOST, userType: 'deleted' }, Date.now(), 'imported')
    expect(svc.dir.identity(GHOST)!.displayName).toBe('Old friend')
  })
})

describe('merging people', () => {
  it('refuses to merge away a live, named account', () => {
    const { c } = setup()
    expect(() => c.mergeUsers(BOB, GHOST)).toThrow(/deleted account/)
    expect(() => c.mergeUsers(GHOST, GHOST)).toThrow(/same person/)
  })

  it('moves messages and the chat, combining messages recorded twice', () => {
    const { svc, c } = setup()
    const r = c.mergeUsers(GHOST, BOB)
    expect(r.chatsMerged).toBe(1)
    // GHOST's chat merged into BOB's live chat: 3 live + 2 new (11 combined).
    expect(count(svc, 'SELECT count(*) AS n FROM messages WHERE chat_id = ?', BOB)).toBe(5)
    expect(count(svc, 'SELECT count(*) AS n FROM messages WHERE chat_id = ?', GHOST)).toBe(0)
    expect(count(svc, 'SELECT count(*) AS n FROM chats WHERE chat_id = ?', GHOST)).toBe(0)
    expect(count(svc, 'SELECT message_count AS n FROM chats WHERE chat_id = ?', BOB)).toBe(5)
    expect(count(svc, 'SELECT count(*) AS n FROM messages WHERE sender_user_id = ?', GHOST)).toBe(0)
    // The combined message keeps both texts and the backup's deletion.
    const m11 = svc.db.prepare('SELECT id, deleted_at, edit_count FROM messages WHERE chat_id = ? AND message_id = ?').get(BOB, serverToTdMessageId(11)) as {
      id: number
      deleted_at: number | null
      edit_count: number
    }
    expect(m11.deleted_at).not.toBeNull()
    expect(m11.edit_count).toBe(1)
    expect(count(svc, 'SELECT count(*) AS n FROM message_sources WHERE message_rowid = ?', m11.id)).toBe(2)
    // The merged person is still BOB (not deleted), and the old id resolves to him.
    expect(svc.dir.identity(BOB)!.deletedAt).toBeNull()
    expect(svc.dir.identity(GHOST)!.userId).toBe(BOB)
    expect(svc.dir.chatTitle(1, BOB)).toBe('Bob Builder')
  })

  it('sends later data for the old id to the merged person (no duplicates, no resurrection)', () => {
    const { svc, c, imp } = setup()
    c.mergeUsers(GHOST, BOB)
    // Re-import of the same backup.
    const obs = svc.merge.observeUser(1, imp, { userId: GHOST, userType: 'deleted' }, Date.now(), 'imported')
    expect(obs.becameDeleted).toBe(false)
    svc.merge.observeChat(1, imp, { chatId: GHOST, kind: 'private', peerUserId: GHOST })
    for (const n of [1, 2, 11]) svc.merge.upsertMessage(1, imp, msg(GHOST, n, n === 2 ? { senderUserId: ME, isOutgoing: true } : {}))
    svc.merge.upsertMessage(1, imp, msg(GHOST, 3))
    expect(count(svc, 'SELECT count(*) AS n FROM users WHERE user_id = ?', GHOST)).toBe(0)
    expect(count(svc, 'SELECT count(*) AS n FROM chats WHERE chat_id = ?', GHOST)).toBe(0)
    expect(count(svc, 'SELECT count(*) AS n FROM messages WHERE chat_id = ?', BOB)).toBe(6)
    expect(count(svc, 'SELECT count(*) AS n FROM messages WHERE chat_id = ? AND message_id = ? AND sender_user_id = ?', BOB, serverToTdMessageId(3), BOB)).toBe(1)
    expect(svc.dir.identity(BOB)!.deletedAt).toBeNull()
  })

  it('re-points the chat when the other person has no chat yet, and fills in a missing name', () => {
    const svc = testServices()
    const imp = importSource(svc.db)
    const live = svc.merge.liveSource(1)
    svc.merge.observeUser(1, imp, { userId: GHOST, userType: 'regular', firstName: 'Ghosty' }, T0 * 1000)
    svc.merge.observeUser(1, imp, { userId: GHOST, userType: 'deleted' }, (T0 + 10) * 1000, 'imported')
    svc.merge.observeChat(1, imp, { chatId: GHOST, kind: 'private', peerUserId: GHOST })
    svc.merge.upsertMessage(1, imp, msg(GHOST, 1))
    svc.merge.observeUser(1, live, { userId: BOB, userType: 'regular', username: 'bobby' })
    const c = new Consolidator(svc.db, svc.merge)
    expect(c.mergeUsers(GHOST, BOB).chatsMerged).toBe(0)
    expect(count(svc, 'SELECT peer_user_id AS n FROM chats WHERE chat_id = ?', GHOST)).toBe(BOB)
    expect(svc.dir.identity(BOB)!.firstName).toBe('Ghosty')
    // Name history moved, but not the "deleted" marker.
    const types = (svc.db.prepare('SELECT user_type FROM user_snapshots WHERE user_id = ?').all(BOB) as { user_type: string }[]).map((s) => s.user_type)
    expect(types).not.toContain('deleted')
  })
})

describe('merging chats', () => {
  it('keeps the live chat, whichever one is picked', () => {
    const { c } = setup()
    const plan = c.planChatMerge(1, GHOST, BOB, GHOST)
    expect(plan.keep.chatId).toBe(BOB)
    expect(plan.fixed).toBe(true)
  })

  it('otherwise prefers a real id, then the newest, and honours a choice', () => {
    const svc = testServices()
    const imp = importSource(svc.db)
    const SYN = 8_000_000_123_456
    for (const [chat, n] of [
      [SYN, 50],
      [BOB, 5],
      [GHOST, 9],
    ] as const) {
      svc.merge.observeChat(1, imp, { chatId: chat, kind: 'private', peerUserId: chat })
      svc.merge.upsertMessage(1, imp, msg(chat, n))
    }
    const c = new Consolidator(svc.db, svc.merge)
    expect(c.planChatMerge(1, SYN, BOB).keep.chatId).toBe(BOB)
    expect(c.planChatMerge(1, BOB, GHOST).keep.chatId).toBe(GHOST)
    const chosen = c.planChatMerge(1, BOB, GHOST, BOB)
    expect(chosen.keep.chatId).toBe(BOB)
    expect(chosen.reason).toBe('you chose it')
  })

  it('in supergroups, only combines messages whose date or text agrees', () => {
    const svc = testServices()
    const live = svc.merge.liveSource(1)
    const imp = importSource(svc.db, 1, 'tg_export_html')
    const A = -1001234
    const B = -1005678
    svc.merge.observeChat(1, live, { chatId: A, kind: 'supergroup', title: 'Club' })
    svc.merge.observeChat(1, imp, { chatId: B, kind: 'supergroup', title: 'Club (old)' })
    svc.merge.upsertMessage(1, live, msg(A, 1, { senderUserId: BOB, text: 'hello' }))
    svc.merge.upsertMessage(1, live, msg(A, 2, { senderUserId: BOB, text: 'live two' }))
    // Same message 1, but the export wrote local time (2 h off).
    svc.merge.upsertMessage(1, imp, msg(B, 1, { senderUserId: BOB, text: 'hello', date: T0 + 60 + 7200 }))
    // A different message that happens to have number 2.
    svc.merge.upsertMessage(1, imp, msg(B, 2, { senderUserId: BOB, text: 'old two', date: T0 - 999_999 }))
    svc.merge.upsertMessage(1, imp, msg(B, 3, { senderUserId: BOB, text: 'old three' }))
    svc.db.prepare("INSERT INTO chat_policies (account_id, chat_id, policy_json) VALUES (1, ?, '{}')").run(B)

    const c = new Consolidator(svc.db, svc.merge)
    const r = c.mergeChats(1, B, A)
    expect(r.keep.chatId).toBe(A)
    expect(r.combined).toBe(1)
    expect(r.moved).toBe(2)
    const rows = svc.db.prepare('SELECT message_id, text FROM messages WHERE chat_id = ? ORDER BY date').all(A) as { message_id: number | null; text: string }[]
    expect(rows.map((x) => x.text)).toEqual(['old two', 'hello', 'live two', 'old three'])
    expect(rows[0]!.message_id).toBeNull() // its number belongs to another message here
    expect(svc.db.prepare('SELECT title FROM chats WHERE chat_id = ?').get(A)).toEqual({ title: 'Club' })
    expect(count(svc, 'SELECT count(*) AS n FROM chat_policies WHERE chat_id = ?', A)).toBe(1)

    // Later data for the merged-away chat goes to the kept one.
    svc.merge.upsertMessage(1, imp, msg(B, 3, { senderUserId: BOB, text: 'old three' }))
    svc.merge.observeChat(1, imp, { chatId: B, kind: 'supergroup', title: 'Club (old)' })
    expect(count(svc, 'SELECT count(*) AS n FROM messages WHERE chat_id = ?', A)).toBe(4)
    expect(count(svc, 'SELECT count(*) AS n FROM chats WHERE chat_id = ?', B)).toBe(0)
    expect(svc.merge.markDeleted(1, B, [serverToTdMessageId(3)], 'live_event')).toHaveLength(1)
  })
})

describe('HTTP', () => {
  it('renames, plans and merges through the API', async () => {
    const { svc } = setup()
    const app = await buildServer({ svc, accounts: new AccountManager(svc) })
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'long enough pw' } })
    const cookie = String(res.headers['set-cookie']).split(';')[0]!
    const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } })

    const renamed = await call('PATCH', `/api/users/${GHOST}`, { customName: 'Old friend' })
    expect(renamed.json().identity.displayName).toBe('Old friend')
    expect((await call('GET', `/api/users?q=old%20fr`)).json().map((u: { userId: number }) => u.userId)).toContain(GHOST)

    const plan = (await call('GET', `/api/chats/1/${GHOST}/merge?with=${BOB}`)).json()
    expect(plan.keep.chatId).toBe(BOB)
    expect(plan.drop.chatId).toBe(GHOST)

    expect((await call('POST', `/api/users/${BOB}/merge`, { into: GHOST })).statusCode).toBe(400)
    const merged = (await call('POST', `/api/users/${GHOST}/merge`, { into: BOB })).json()
    expect(merged.user.identity.userId).toBe(BOB)
    expect((await call('GET', `/api/users/${GHOST}`)).json().identity.userId).toBe(BOB)
    expect((await call('GET', `/api/chats/1/${GHOST}`)).json().chatId).toBe(BOB)
    await app.close()
  })
})
