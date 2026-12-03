import { describe, expect, it } from 'vitest'
import { BackupGaps, GONE_FROM_BACKUP } from '../src/ingest/backup-gaps.ts'
import { Consolidator } from '../src/ingest/consolidate.ts'
import { MISSING_FROM_HISTORY } from '../src/ingest/merge.ts'
import type { MessageRecord } from '../src/ingest/types.ts'
import { SYNTHETIC_USER_BASE } from '../src/import/util.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { importSource, testServices } from './helpers.ts'

const T0 = 1_700_000_000
const BOB = 3001
const msg = (chatId: number, n: number, over: Partial<MessageRecord> = {}): MessageRecord => ({
  chatId,
  messageId: serverToTdMessageId(n),
  date: T0 + n * 60,
  senderUserId: BOB,
  isOutgoing: false,
  kind: 'text',
  text: `message ${n}`,
  media: [],
  ...over,
})

function setup() {
  const svc = testServices()
  const live = svc.merge.liveSource(1)
  svc.merge.observeUser(1, live, { userId: BOB, userType: 'regular', firstName: 'Bob' })
  svc.merge.observeChat(1, live, { chatId: BOB, kind: 'private', peerUserId: BOB })
  /** A finished backup made at `takenAt` (unix seconds). */
  const backup = (takenAt: number) => {
    const id = importSource(svc.db)
    svc.db.prepare("UPDATE sources SET state = 'done', taken_at = ? WHERE id = ?").run(takenAt, id)
    return id
  }
  const row = (chatId: number, n: number) =>
    svc.db.prepare('SELECT id, deleted_at, deleted_how, present_at FROM messages WHERE account_id = 1 AND chat_id = ? AND message_id = ?').get(chatId, serverToTdMessageId(n)) as {
      id: number
      deleted_at: number | null
      deleted_how: string | null
      present_at: number | null
    }
  const deletedCount = (chatId: number) => (svc.db.prepare('SELECT deleted_count AS n FROM chats WHERE account_id = 1 AND chat_id = ?').get(chatId) as { n: number }).n
  return { svc, live, backup, row, deletedCount }
}

describe('history downloads and deletions', () => {
  it('a message the download brings down is no longer marked deleted, and a later backup check leaves it so', () => {
    const { svc, live, backup, row, deletedCount } = setup()
    // An old backup has messages 1-3; a later one lacks 2, so 2 was marked "missing from a later backup".
    const early = backup(T0 + 1000)
    const later = backup(T0 + 5000)
    for (const n of [1, 2, 3]) svc.merge.upsertMessage(1, early, msg(BOB, n))
    for (const n of [1, 3]) svc.merge.upsertMessage(1, later, msg(BOB, n))
    new BackupGaps(svc.db).recheckChat(1, BOB)
    expect(row(BOB, 2).deleted_how).toBe(GONE_FROM_BACKUP)
    // And 3 was seen deleted live.
    svc.merge.markDeleted(1, BOB, [serverToTdMessageId(3)], 'live_event')
    expect(deletedCount(BOB)).toBe(2)

    // The history download brings down 2 and 3: Telegram has them.
    const ids = [2, 3].map((n) => svc.merge.upsertMessage(1, live, msg(BOB, n)).rowid)
    expect(svc.merge.confirmPresent(1, BOB, ids, T0 + 9000)).toBe(2)
    expect(row(BOB, 2)).toMatchObject({ deleted_at: null, deleted_how: null, present_at: T0 + 9000 })
    expect(row(BOB, 3).deleted_at).toBeNull()
    expect(deletedCount(BOB)).toBe(0)
    new BackupGaps(svc.db).recheckChat(1, BOB)
    expect(row(BOB, 2).deleted_at).toBeNull()
  })

  it('a finished download marks what it did not bring down, within the span it covered', () => {
    const { svc, live, row, deletedCount } = setup()
    for (const n of [1, 2, 3, 4, 5, 6]) svc.merge.upsertMessage(1, live, msg(BOB, n))
    svc.merge.upsertMessage(1, live, msg(BOB, 7, { messageId: null, text: 'a message without an id' }))
    // The download started after message 5 and got back 2, 3 and 5; message 6 arrived while it ran.
    const present = new Set([2, 3, 5].map((n) => row(BOB, n).id))
    const startedAt = T0 + 5 * 60 + 30
    const marked = svc.merge.markMissingFromHistory(1, BOB, present, T0 + 2 * 60, startedAt)
    // 1 is older than anything it got (maybe hidden), 6 newer than its start, 7 has no id: left alone.
    expect(marked).toEqual([row(BOB, 4).id])
    expect(row(BOB, 4).deleted_how).toBe(MISSING_FROM_HISTORY)
    for (const n of [1, 2, 3, 5, 6]) expect(row(BOB, n).deleted_at).toBeNull()
    expect(deletedCount(BOB)).toBe(1)
  })
})

describe('merging chats with a message deleted in one copy only', () => {
  const PH = SYNTHETIC_USER_BASE + 40 // the placeholder chat an import made

  function twoCopies(aliveCopy: 'later backup' | 'earlier backup' | 'confirmed later' | 'live only') {
    const s = setup()
    const { svc, live, backup } = s
    svc.merge.observeUser(1, live, { userId: PH, userType: 'regular', firstName: 'Bob?' })
    svc.merge.observeChat(1, live, { chatId: PH, kind: 'private', peerUserId: PH })
    const deletedAt = (T0 + 3000) * 1000
    // In the live chat, message 1 was seen deleted.
    svc.merge.upsertMessage(1, live, msg(BOB, 1))
    svc.merge.markDeleted(1, BOB, [serverToTdMessageId(1)], 'live_event', deletedAt)
    // The other copy, not deleted.
    const src = aliveCopy === 'later backup' ? backup(T0 + 6000) : aliveCopy === 'live only' ? live : backup(T0 + 1000)
    svc.merge.upsertMessage(1, src, msg(PH, 1))
    if (aliveCopy === 'confirmed later') svc.merge.confirmPresent(1, PH, [s.row(PH, 1).id], T0 + 7000)
    new Consolidator(svc.db, svc.merge).mergeChats(1, BOB, PH, BOB)
    return { ...s, deletedAt }
  }

  it('is not deleted when the other copy was seen after the deletion', () => {
    for (const k of ['later backup', 'confirmed later'] as const) {
      const { row, deletedCount } = twoCopies(k)
      expect(row(BOB, 1).deleted_at).toBeNull()
      expect(deletedCount(BOB)).toBe(0)
    }
  })

  it('stays deleted when the other copy is from before the deletion', () => {
    for (const k of ['earlier backup', 'live only'] as const) {
      const { row, deletedAt, deletedCount } = twoCopies(k)
      expect(row(BOB, 1)).toMatchObject({ deleted_at: deletedAt, deleted_how: 'live_event' })
      expect(deletedCount(BOB)).toBe(1)
    }
  })
})
