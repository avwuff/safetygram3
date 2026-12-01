import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ImportManager } from '../src/import/manager.ts'
import { Consolidator } from '../src/ingest/consolidate.ts'
import { syntheticUserId } from '../src/import/util.ts'
import { tempDir, testServices } from './helpers.ts'

const T0 = 1_609_495_200 // 2021-01-01

/** A one-chat Telegram Desktop JSON export: message n is dated T0 + n minutes, sent by `peer` when odd. */
function writeJson(root: string, folder: string, peer: number, ids: number[]): string {
  const dir = path.join(root, folder)
  fs.mkdirSync(dir, { recursive: true })
  const messages = ids.map((n) => ({
    id: n,
    type: 'message',
    date: new Date((T0 + n * 60) * 1000).toISOString().slice(0, 19),
    date_unixtime: String(T0 + n * 60),
    from: n % 2 ? null : 'Alice Tester',
    from_id: n % 2 ? `user${peer}` : 'user1001',
    text: `message ${n} with ${peer}`,
  }))
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ name: null, type: 'personal_chat', id: peer, messages }))
  return folder
}

/** A full HTML export with one chat per entry of `chats`. */
function writeHtml(root: string, folder: string, chats: { title: string; ids: number[]; from?: (n: number) => string }[]): string {
  chats.forEach((c, i) => {
    const dir = path.join(root, folder, 'chats', `chat_${String(i + 1).padStart(3, '0')}`)
    fs.mkdirSync(dir, { recursive: true })
    const msgs = c.ids
      .map((n) => {
        const d = new Date((T0 + n * 60) * 1000)
        const p = (x: number) => String(x).padStart(2, '0')
        const stamp = `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:00 UTC+00:00`
        return `<div class="message default clearfix" id="message${n}"><div class="body">
          <div class="pull_right date details" title="${stamp}">x</div>
          <div class="from_name">${c.from ? c.from(n) : n % 2 ? c.title : 'Alice Tester'}</div><div class="text">html ${n}</div></div></div>`
      })
      .join('\n')
    fs.writeFileSync(
      path.join(dir, 'messages.html'),
      `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body><div class="page_wrap">
       <div class="page_header"><div class="content"><div class="text bold">${c.title}</div></div></div>
       <div class="page_body chat_page"><div class="history">${msgs}</div></div></div></body></html>`,
    )
  })
  fs.writeFileSync(path.join(root, folder, 'export_results.html'), '<html></html>')
  return folder
}

function setup() {
  const base = testServices()
  const importsDir = tempDir('sg-clear-')
  const svc = { ...base, cfg: { ...base.cfg, importsDir } }
  svc.db.prepare('UPDATE accounts SET tg_user_id = 1001 WHERE account_id = 1').run()
  svc.merge.observeUser(1, svc.merge.liveSource(1), { userId: 1001, firstName: 'Alice', lastName: 'Tester' }, 1_600_000_000_000)
  const mgr = new ImportManager(svc)
  const run = async (p: string) => {
    const job = await mgr.start({ accountId: 1, path: p })
    await mgr.idle()
    const done = mgr.get(job.id)!
    expect(done.state, done.error ?? '').toBe('done')
    return done
  }
  const chatCount = (chatId: number) =>
    (svc.db.prepare('SELECT count(*) AS n FROM messages WHERE account_id = 1 AND chat_id = ?').get(chatId) as { n: number }).n
  return { svc: { ...svc, consolidate: new Consolidator(svc.db, svc.merge) }, importsDir, run, chatCount }
}

describe('HTML export: chats with deleted accounts', () => {
  it('keeps every "Deleted Account" chat apart', async () => {
    const { svc, importsDir, run } = setup()
    await run(
      writeHtml(importsDir, 'DataExport_2021-02-01', [
        { title: 'Deleted Account', ids: [1, 2, 3] },
        { title: 'Deleted Account', ids: [10, 11, 12, 13] },
      ]),
    )
    const chats = svc.db.prepare('SELECT chat_id, peer_user_id, message_count FROM chats ORDER BY message_count').all() as {
      chat_id: number
      peer_user_id: number
      message_count: number
    }[]
    expect(chats.map((c) => c.message_count)).toEqual([3, 4])
    expect(new Set(chats.map((c) => c.peer_user_id)).size).toBe(2)
    for (const c of chats) {
      const u = svc.db.prepare('SELECT first_name, deleted_at FROM users WHERE user_id = ?').get(c.peer_user_id) as { first_name: string | null; deleted_at: number | null }
      expect(u.first_name).toBeNull()
      expect(u.deleted_at).not.toBeNull()
    }
  })

  it('a "Deleted Account" chat goes to the person who already has its messages', async () => {
    const { svc, importsDir, run, chatCount } = setup()
    await run(writeJson(importsDir, 'ChatExport_a', 3003, [1, 2, 3, 4]))
    const job = await run(writeHtml(importsDir, 'DataExport_2021-02-01', [{ title: 'Deleted Account', ids: [1, 2, 3, 4, 5] }]))
    expect(job.progress!.warnings.join(' ')).toMatch(/matched to a known person/)
    expect(chatCount(3003)).toBe(5)
    expect((svc.db.prepare('SELECT count(*) AS n FROM chats').get() as { n: number }).n).toBe(1)
  })

  it('a re-import takes each chat back out of the placeholder older versions shared between them', async () => {
    const { svc, importsDir, run, chatCount } = setup()
    const folder = writeHtml(importsDir, 'DataExport_2021-02-01', [
      { title: 'Deleted Account', ids: [1, 2, 3] },
      { title: 'Deleted Account', ids: [10, 11, 12, 13] },
    ])
    const job = await run(folder)
    // As an older version left it: both chats in the one "Deleted Account" placeholder.
    const shared = syntheticUserId('html|Deleted Account')
    svc.merge.observeUser(1, job.id, { userId: shared, userType: 'unknown', firstName: 'Deleted', lastName: 'Account' }, 1)
    svc.merge.observeChat(1, job.id, { chatId: shared, kind: 'private', peerUserId: shared }, 1)
    const placeholders = (svc.db.prepare('SELECT chat_id FROM chats WHERE chat_id <> ?').all(shared) as { chat_id: number }[]).map((c) => c.chat_id)
    for (const c of placeholders) svc.merge.relocateSourceMessages(1, job.id, c, shared)
    expect(chatCount(shared)).toBe(7)

    await run(folder)
    expect(chatCount(shared)).toBe(0)
    expect(placeholders.map(chatCount).sort()).toEqual([3, 4])
  })
})

describe('clearing what imports put on a person', () => {
  it('undoes a wrong merge: after a re-import each person has their own chat again', async () => {
    const { svc, importsDir, run, chatCount } = setup()
    const a = writeJson(importsDir, 'ChatExport_a', 3003, [1, 2, 3, 4])
    const b = writeJson(importsDir, 'ChatExport_b', 3004, [20, 21, 22])
    await run(a)
    await run(b)
    svc.consolidate.mergeUsers(3004, 3003) // the wrong merge
    expect(chatCount(3003)).toBe(7)
    expect(chatCount(3004)).toBe(0)

    const preview = svc.consolidate.clearImported(3003, { dryRun: true })
    expect(preview).toMatchObject({ messages: 7, unmerged: 1 })
    expect(preview.sources.map((s) => s.messages)).toEqual([4, 3])
    expect(chatCount(3003)).toBe(7) // a dry run changes nothing

    const r = svc.consolidate.clearImported(3003)
    expect(r).toMatchObject({ messages: 7, chatsRemoved: 1, unmerged: 1 })
    expect(chatCount(3003)).toBe(0)

    await run(a)
    await run(b)
    expect(chatCount(3003)).toBe(4)
    expect(chatCount(3004)).toBe(3)
    expect(svc.db.prepare('SELECT count(*) AS n FROM messages WHERE chat_id = 3004 AND sender_user_id = 3004').get()).toEqual({ n: 1 }) // message 21
  })

  it('keeps messages a live log has', () => {
    const { svc } = setup()
    const live = svc.merge.liveSource(1)
    const other = Number(svc.db.prepare("INSERT INTO sources (account_id, kind, started_at, state) VALUES (1, 'tg_export_json', 1, 'done')").run().lastInsertRowid)
    svc.merge.observeUser(1, live, { userId: 3003, firstName: 'Carl' }, 1)
    svc.merge.observeChat(1, live, { chatId: 3003, kind: 'private', peerUserId: 3003 }, 1)
    const msg = (src: number, n: number) =>
      svc.merge.upsertMessage(1, src, {
        chatId: 3003,
        messageId: n * 2 ** 20,
        date: T0 + n,
        senderUserId: 3003,
        isOutgoing: false,
        kind: 'text',
        text: `m${n}`,
        replyTo: null,
        forward: null,
        extra: null,
        media: [],
      })
    msg(live, 1)
    msg(other, 1)
    msg(other, 2)
    const r = svc.consolidate.clearImported(3003)
    expect(r).toMatchObject({ messages: 1, chatsRemoved: 0, personRemoved: false })
    expect(svc.db.prepare('SELECT message_count FROM chats WHERE chat_id = 3003').get()).toEqual({ message_count: 1 })
  })
})

describe('re-importing an HTML export of a group', () => {
  const GROUP = -500
  const from = (n: number) => ['Alice Tester', 'Carl Climber', 'Dina Diver'][n % 3]!

  function group() {
    const t = setup()
    const live = t.svc.merge.liveSource(1)
    t.svc.merge.observeChat(1, live, { chatId: GROUP, kind: 'basic_group', peerUserId: null, title: 'Climbing club' }, 1)
    // Carl is called something else now; his old name is in his history.
    t.svc.merge.observeUser(1, live, { userId: 3001, firstName: 'Carl', lastName: 'Climber' }, 1_500_000_000_000)
    t.svc.merge.observeUser(1, live, { userId: 3001, firstName: 'C.', lastName: null }, 1_600_000_000_000)
    t.svc.merge.upsertMessage(1, live, {
      chatId: GROUP,
      messageId: 900 * 2 ** 20,
      date: T0 + 90_000,
      senderUserId: 3001,
      isOutgoing: false,
      kind: 'text',
      text: 'live',
      replyTo: null,
      forward: null,
      extra: null,
      media: [],
    })
    const folder = writeHtml(t.importsDir, 'DataExport_2021-02-01', [{ title: 'Climbing club', ids: [1, 2, 3, 4, 5, 6], from }])
    const senders = () =>
      Object.fromEntries(
        (t.svc.db.prepare('SELECT message_id, sender_user_id FROM messages WHERE chat_id = ? AND message_id < ? ORDER BY message_id').all(GROUP, 900 * 2 ** 20) as {
          message_id: number
          sender_user_id: number
        }[]).map((r) => [r.message_id / 2 ** 20, r.sender_user_id]),
      )
    return { ...t, folder, senders }
  }

  it('finds senders by an earlier name', async () => {
    const { run, folder, senders } = group()
    await run(folder)
    expect(senders()[1]).toBe(3001)
    expect(senders()[4]).toBe(3001)
  })

  it('a sender placeholder merged into someone stays merged when the export is imported again', async () => {
    const { svc, run, folder, senders, chatCount } = group()
    svc.merge.observeUser(1, svc.merge.liveSource(1), { userId: 3002, firstName: 'Dee' }, 1_600_000_000_000)
    await run(folder)
    const placeholder = senders()[2]!
    expect(placeholder).not.toBe(3002)
    svc.consolidate.mergeUsers(placeholder, 3002)
    const people = (svc.db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n

    await run(folder)
    expect(senders()[2]).toBe(3002)
    expect(senders()[5]).toBe(3002)
    expect((svc.db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n).toBe(people)
    expect(chatCount(GROUP)).toBe(7)
  })
})

describe('telling which senders are you, after an import could not', () => {
  // You appear under two old names, neither the account's, so the import can't tell.
  const from = (n: number) => (n % 3 === 0 ? 'Bob Builder' : n % 3 === 1 ? 'Ally Old' : 'Ally Older')

  it('makes their messages yours, merges the placeholders into you, and a re-import keeps it', async () => {
    const { svc, importsDir, run } = setup()
    const folder = writeHtml(importsDir, 'DataExport_2021-02-01', [{ title: 'Bob Builder', ids: [1, 2, 3, 4, 5, 6], from }])
    await run(folder)
    const chat = svc.db.prepare('SELECT chat_id FROM chats').get() as { chat_id: number }
    const out = () => (svc.db.prepare('SELECT count(*) AS n FROM messages WHERE chat_id = ? AND is_outgoing = 1 AND sender_user_id = 1001').get(chat.chat_id) as { n: number }).n
    expect(out()).toBe(0)
    expect(svc.consolidate.needsOwner(1, chat.chat_id)).toBe(true)

    const senders = svc.consolidate.chatSenders(1, chat.chat_id)
    expect(senders).toHaveLength(3)
    const named = (u: number) => (svc.db.prepare('SELECT first_name FROM users WHERE user_id = ?').get(u) as { first_name: string }).first_name
    const mine = senders.filter((s) => named(s.userId) === 'Ally').map((s) => s.userId)
    expect(mine).toHaveLength(2)

    // With you unknown, every name looked like a member: it was imported as a group.
    expect(svc.db.prepare('SELECT kind FROM chats WHERE chat_id = ?').get(chat.chat_id)).toEqual({ kind: 'basic_group' })
    expect(svc.consolidate.markOwner(1, chat.chat_id, mine)).toEqual({ messages: 4, merged: 2, personal: true })
    expect(out()).toBe(4)
    expect(svc.consolidate.needsOwner(1, chat.chat_id)).toBe(false)
    const fixed = svc.db.prepare('SELECT kind, peer_user_id FROM chats WHERE chat_id = ?').get(chat.chat_id) as { kind: string; peer_user_id: number }
    expect(fixed.kind).toBe('private')
    expect(svc.db.prepare('SELECT first_name, last_name FROM users WHERE user_id = ?').get(fixed.peer_user_id)).toEqual({ first_name: 'Bob', last_name: 'Builder' })

    // Your old names are now in your name history: importing again finds you, and the same chat.
    await run(folder)
    expect(out()).toBe(4)
    expect((svc.db.prepare('SELECT count(*) AS n FROM chats').get() as { n: number }).n).toBe(1)
    expect(svc.consolidate.needsOwner(1, chat.chat_id)).toBe(false)
  })

  it('merging an import placeholder into you with the person merge makes its messages yours', () => {
    const { svc } = setup()
    const live = svc.merge.liveSource(1)
    const imp = Number(svc.db.prepare("INSERT INTO sources (account_id, kind, started_at, state) VALUES (1, 'tg_export_html', 1, 'done')").run().lastInsertRowid)
    svc.merge.observeUser(1, live, { userId: 1001, firstName: 'Ally' }, 1)
    svc.merge.observeUser(1, live, { userId: 3004, firstName: 'Dee' }, 1)
    svc.merge.observeChat(1, live, { chatId: -4004, kind: 'basic_group', title: 'Old club' }, 1)
    const ghost = syntheticUserId('html|-4004|Ally Old')
    svc.merge.observeUser(1, imp, { userId: ghost, userType: 'unknown', firstName: 'Ally', lastName: 'Old' }, 1)
    const msg = (n: number, sender: number) =>
      svc.merge.upsertMessage(1, imp, {
        chatId: -4004, messageId: n * 2 ** 20, date: T0 + n, senderUserId: sender, isOutgoing: false, kind: 'text', text: `m${n}`, replyTo: null, forward: null, extra: null, media: [],
      })
    msg(1, ghost)
    msg(2, 3004)
    svc.consolidate.mergeUsers(ghost, 1001)
    expect(svc.db.prepare('SELECT sender_user_id AS s, is_outgoing AS o FROM messages ORDER BY date').all()).toEqual([
      { s: 1001, o: 1 },
      { s: 3004, o: 0 },
    ])
  })

  it('in a personal chat, picks out your messages that got another sender (as after merging in such an import)', async () => {
    const { svc } = setup()
    const live = svc.merge.liveSource(1)
    const imp = Number(svc.db.prepare("INSERT INTO sources (account_id, kind, started_at, state) VALUES (1, 'tg_export_html', 1, 'done')").run().lastInsertRowid)
    svc.merge.observeUser(1, live, { userId: 3003, firstName: 'Carl' }, 1)
    svc.merge.observeChat(1, live, { chatId: 3003, kind: 'private', peerUserId: 3003 }, 1)
    const ghost = syntheticUserId('html|3003|Ally Old')
    svc.merge.observeUser(1, imp, { userId: ghost, userType: 'unknown', firstName: 'Ally', lastName: 'Old' }, 1)
    const msg = (n: number, sender: number, out: boolean) =>
      svc.merge.upsertMessage(1, out ? live : imp, {
        chatId: 3003, messageId: n * 2 ** 20, date: T0 + n, senderUserId: sender, isOutgoing: out, kind: 'text', text: `m${n}`, replyTo: null, forward: null, extra: null, media: [],
      })
    msg(1, 1001, true)
    msg(2, 3003, false)
    msg(3, ghost, false)
    expect(svc.consolidate.needsOwner(1, 3003)).toBe(true)
    expect(() => svc.consolidate.markOwner(1, 3003, [3003])).toThrow(/other person/)
    expect(svc.consolidate.markOwner(1, 3003, [ghost])).toEqual({ messages: 1, merged: 1, personal: false })
    expect(svc.db.prepare('SELECT sender_user_id AS s, is_outgoing AS o FROM messages ORDER BY date').all()).toEqual([
      { s: 1001, o: 1 },
      { s: 3003, o: 0 },
      { s: 1001, o: 1 },
    ])
    expect(svc.consolidate.needsOwner(1, 3003)).toBe(false)
  })
})
