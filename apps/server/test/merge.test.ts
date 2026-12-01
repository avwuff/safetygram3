import { beforeEach, describe, expect, it } from 'vitest'
import type { DB } from '../src/db/db.ts'
import { MergeEngine } from '../src/ingest/merge.ts'
import type { MessageRecord } from '../src/ingest/types.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { fakeClock, importSource, testDb } from './helpers.ts'

const CHAT = 5550001
const ALICE = 5550001

function msg(over: Partial<MessageRecord> = {}): MessageRecord {
  return {
    chatId: CHAT,
    messageId: serverToTdMessageId(100),
    date: 1_700_000_000,
    senderUserId: ALICE,
    isOutgoing: false,
    kind: 'text',
    text: 'hello there',
    media: [],
    ...over,
  }
}

describe('MergeEngine messages', () => {
  let db: DB
  let m: MergeEngine
  let live: number
  const clock = fakeClock()

  beforeEach(() => {
    db = testDb()
    m = new MergeEngine(db, clock)
    live = m.liveSource(1)
    m.observeChat(1, live, { chatId: CHAT, kind: 'private', peerUserId: ALICE })
  })

  it('reinterpret finds a message in the chat its chat was merged into, and keeps edited-away text searchable', () => {
    const OTHER = 5550002
    const a = m.upsertMessage(1, live, msg({ kind: 'other', text: 'first wording' }))
    m.applyEdit(1, live, msg({ kind: 'other', text: 'second wording', editDate: 1_700_000_100 }))
    // OTHER was merged into CHAT: updates under OTHER's id belong to CHAT's rows.
    db.prepare('INSERT INTO chat_aliases (account_id, from_chat_id, to_chat_id, merged_at) VALUES (1, ?, ?, 0)').run(OTHER, CHAT)
    m.reloadAliases()
    const r = m.reinterpret(1, live, msg({ chatId: OTHER, kind: 'rich', text: 'second wording, in full' }))
    expect(r?.rowid).toBe(a.rowid)
    expect(db.prepare('SELECT kind, text, search_text FROM messages WHERE id = ?').get(a.rowid)).toEqual({
      kind: 'rich',
      text: 'second wording, in full',
      search_text: 'second wording, in full\nfirst wording',
    })
  })

  it('inserts once and dedupes by (account, chat, message_id)', () => {
    const a = m.upsertMessage(1, live, msg())
    const b = m.upsertMessage(1, live, msg())
    expect(a.inserted).toBe(true)
    expect(b.inserted).toBe(false)
    expect(b.rowid).toBe(a.rowid)
    expect(db.prepare('SELECT count(*) c FROM messages').get()).toEqual({ c: 1 })
    expect(db.prepare('SELECT message_count FROM chats').get()).toEqual({ message_count: 1 })
  })

  it('keeps the same message id in different chats and accounts separate', () => {
    m.upsertMessage(1, live, msg())
    m.upsertMessage(1, live, msg({ chatId: 777 }))
    m.upsertMessage(2, m.liveSource(2), msg())
    expect(db.prepare('SELECT count(*) c FROM messages').get()).toEqual({ c: 3 })
  })

  it('records edits as versions and keeps edited-away text searchable', () => {
    const { rowid } = m.upsertMessage(1, live, msg({ text: 'meet at 5pm' }))
    m.applyEdit(1, live, msg({ text: 'meet at 6pm', editDate: 1_700_000_100 }))
    const row = db.prepare('SELECT text, edit_count, search_text FROM messages WHERE id = ?').get(rowid) as Record<string, unknown>
    expect(row.text).toBe('meet at 6pm')
    expect(row.edit_count).toBe(1)
    const hits = db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH '\"5pm\"'").all()
    expect(hits).toEqual([{ rowid }])
    const versions = db.prepare('SELECT text FROM message_versions WHERE message_rowid = ? ORDER BY version_at').all(rowid)
    expect(versions).toEqual([{ text: 'meet at 5pm' }, { text: 'meet at 6pm' }])
  })

  it('an edit that replaces the photo keeps the old one with the version that showed it', () => {
    const photo = (u: string) => [{ role: 'main' as const, kind: 'photo', tgUniqueId: u }]
    const { rowid } = m.upsertMessage(1, live, msg({ kind: 'photo', text: 'the view', media: photo('p1') }))
    // A caption edit with the same photo: no file change.
    m.applyEdit(1, live, msg({ kind: 'photo', text: 'the view!', media: photo('p1'), editDate: 1_700_000_100 }))
    // The photo replaced, caption unchanged: still a new version.
    m.applyEdit(1, live, msg({ kind: 'photo', text: 'the view!', media: photo('p2'), editDate: 1_700_000_200 }))
    const id = (u: string) => (db.prepare('SELECT id FROM media WHERE tg_unique_id = ?').get(u) as { id: number }).id
    expect(db.prepare('SELECT media_id AS m, role FROM message_media WHERE message_rowid = ? ORDER BY role').all(rowid)).toEqual([
      { m: id('p2'), role: 'main' },
      { m: id('p1'), role: 'previous' },
    ])
    expect(db.prepare('SELECT text, media_json FROM message_versions WHERE message_rowid = ? ORDER BY version_at').all(rowid)).toEqual([
      { text: 'the view', media_json: JSON.stringify([id('p1')]) },
      { text: 'the view!', media_json: JSON.stringify([id('p1')]) },
      { text: 'the view!', media_json: JSON.stringify([id('p2')]) },
    ])
    expect(db.prepare('SELECT edit_count FROM messages WHERE id = ?').get(rowid)).toEqual({ edit_count: 2 })
  })

  it('an import can supply the original text of a message first seen already edited', () => {
    const { rowid } = m.upsertMessage(1, live, msg({ text: 'edited', editDate: 1_700_000_500 }))
    const imp = importSource(db)
    const r = m.upsertMessage(1, imp, msg({ text: 'original' }))
    expect(r.rowid).toBe(rowid)
    expect(r.versionAdded).toBe(true)
    const row = db.prepare('SELECT text, edit_count FROM messages WHERE id = ?').get(rowid)
    expect(row).toEqual({ text: 'edited', edit_count: 1 }) // latest version still wins
    expect(db.prepare('SELECT source_id FROM message_sources WHERE message_rowid = ? ORDER BY source_id').all(rowid)).toEqual([
      { source_id: live },
      { source_id: imp },
    ])
  })

  it('matches id-less records by fingerprint with ±1s tolerance, then adopts the id', () => {
    const imp = importSource(db, 1, 'tg_export_html')
    const a = m.upsertMessage(1, imp, msg({ messageId: null, date: 1_700_000_001 }))
    const b = m.upsertMessage(1, live, msg())
    expect(b.rowid).toBe(a.rowid)
    expect(db.prepare('SELECT message_id FROM messages').get()).toEqual({ message_id: serverToTdMessageId(100) })
  })

  it('deletion flags are sticky and keep the earliest time', () => {
    const { rowid } = m.upsertMessage(1, live, msg())
    expect(m.markDeleted(1, CHAT, [serverToTdMessageId(100)], 'live_event', 5000)).toEqual([rowid])
    expect(m.markDeleted(1, CHAT, [serverToTdMessageId(100)], 'live_event', 6000)).toEqual([])
    // An import that knew of the deletion earlier moves the time back, never clears it.
    m.upsertMessage(1, importSource(db), msg({ deletedAt: 4000, deletedHow: 'imported' }))
    expect(db.prepare('SELECT deleted_at, deleted_how FROM messages').get()).toEqual({ deleted_at: 4000, deleted_how: 'live_event' })
    expect(db.prepare('SELECT deleted_count FROM chats').get()).toEqual({ deleted_count: 1 })
  })

  it('chat wipe marks every remaining message', () => {
    for (let i = 1; i <= 5; i++) m.upsertMessage(1, live, msg({ messageId: serverToTdMessageId(i), text: `m${i}` }))
    m.markDeleted(1, CHAT, [serverToTdMessageId(1)], 'live_event', 1)
    const marked = m.markChatWiped(1, CHAT, 'chat_wipe', 2)
    expect(marked).toHaveLength(4)
    expect(m.chatCounts(1, CHAT)).toEqual({ total: 5, alive: 0 })
    expect(db.prepare('SELECT wiped_at, deleted_count FROM chats').get()).toEqual({ wiped_at: 2, deleted_count: 5 })
  })

  it('dedupes media by Telegram unique id and links it once', () => {
    const ref = { role: 'main' as const, kind: 'photo', tgUniqueId: 'AQADxyz', tgFileId: 42, size: 1000 }
    const a = m.upsertMessage(1, live, msg({ kind: 'photo', media: [ref] }))
    const b = m.upsertMessage(1, live, msg({ kind: 'photo', media: [ref] }))
    expect(a.mediaIds).toHaveLength(1)
    expect(b.mediaIds).toHaveLength(0)
    m.upsertMessage(1, live, msg({ messageId: serverToTdMessageId(101), kind: 'photo', media: [ref] }))
    expect(db.prepare('SELECT count(*) c FROM media').get()).toEqual({ c: 1 })
    expect(db.prepare('SELECT count(*) c FROM message_media').get()).toEqual({ c: 2 })
  })
})

describe('MergeEngine users', () => {
  let db: DB
  let m: MergeEngine
  let live: number
  const clock = fakeClock()

  beforeEach(() => {
    db = testDb()
    m = new MergeEngine(db, clock)
    live = m.liveSource(1)
  })

  it('stores only changes as snapshots and reports name changes', () => {
    clock.set(1000)
    m.observeUser(1, live, { userId: ALICE, userType: 'regular', firstName: 'Alice', lastName: 'Smith', username: 'alices' })
    clock.set(2000)
    const same = m.observeUser(1, live, { userId: ALICE, userType: 'regular', firstName: 'Alice', lastName: 'Smith', username: 'alices' })
    expect(same.nameChanged).toBeNull()
    clock.set(3000)
    const changed = m.observeUser(1, live, { userId: ALICE, firstName: 'Alicia', lastName: 'Smith' })
    expect(changed.nameChanged).toEqual({ from: 'Alice Smith', to: 'Alicia Smith' })
    expect(db.prepare('SELECT count(*) c FROM user_snapshots').get()).toEqual({ c: 2 })
    // username carried over from the previous snapshot when the patch omits it
    expect(db.prepare('SELECT username FROM users').get()).toEqual({ username: 'alices' })
  })

  it('a bio-only update keeps the name', () => {
    m.observeUser(1, live, { userId: ALICE, userType: 'regular', firstName: 'Alice', lastName: '' })
    clock.advance(10)
    m.observeUser(1, live, { userId: ALICE, bio: 'hi!' })
    expect(db.prepare('SELECT first_name, bio FROM users').get()).toEqual({ first_name: 'Alice', bio: 'hi!' })
  })

  it('a deleted account keeps its last known identity and reports deletion once', () => {
    clock.set(1000)
    m.observeUser(1, live, { userId: ALICE, userType: 'regular', firstName: 'Alice', lastName: 'Smith', username: 'alices', phone: '15550001' })
    clock.set(2000)
    const d1 = m.observeUser(1, live, { userId: ALICE, userType: 'deleted', firstName: '', lastName: '' })
    clock.set(3000)
    const d2 = m.observeUser(1, live, { userId: ALICE, userType: 'deleted', firstName: '', lastName: '' })
    expect(d1.becameDeleted).toBe(true)
    expect(d2.becameDeleted).toBe(false)
    const u = db.prepare('SELECT first_name, last_name, username, phone, deleted_at, deleted_how FROM users').get()
    expect(u).toEqual({ first_name: 'Alice', last_name: 'Smith', username: 'alices', phone: '15550001', deleted_at: 2000, deleted_how: 'live_update' })
    expect(db.prepare('SELECT user_type FROM user_snapshots ORDER BY observed_at').all()).toEqual([{ user_type: 'regular' }, { user_type: 'deleted' }])
  })

  it('never records "Deleted Account" as a real name', () => {
    m.observeUser(1, live, { userId: ALICE, userType: 'regular', firstName: 'Alice', lastName: null })
    clock.advance(10)
    m.observeUser(1, live, { userId: ALICE, firstName: 'Deleted Account', lastName: '' })
    expect(db.prepare('SELECT first_name FROM users').get()).toEqual({ first_name: 'Alice' })
  })

  it('an older import does not override the current identity but fills history', () => {
    clock.set(10_000)
    m.observeUser(1, live, { userId: ALICE, userType: 'regular', firstName: 'Current', lastName: null })
    const imp = importSource(db)
    m.observeUser(1, imp, { userId: ALICE, userType: 'regular', firstName: 'Old Name', lastName: null }, 5_000)
    expect(db.prepare('SELECT first_name FROM users').get()).toEqual({ first_name: 'Current' })
    expect(db.prepare('SELECT first_name FROM user_snapshots ORDER BY observed_at').all()).toEqual([
      { first_name: 'Old Name' },
      { first_name: 'Current' },
    ])
  })

  it('imports give names back to accounts that were later deleted', () => {
    clock.set(10_000)
    m.observeUser(1, live, { userId: ALICE, userType: 'deleted', firstName: '', lastName: '' })
    expect(db.prepare('SELECT first_name FROM users').get()).toEqual({ first_name: null })
    m.observeUser(1, importSource(db), { userId: ALICE, userType: 'regular', firstName: 'Alice', lastName: 'Smith' }, 5_000)
    expect(db.prepare('SELECT first_name, deleted_at FROM users').get()).toEqual({ first_name: 'Alice', deleted_at: 10_000 })
  })
})
