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
function writeHtml(root: string, folder: string, chats: { title: string; ids: number[] }[]): string {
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
          <div class="from_name">${n % 2 ? c.title : 'Alice Tester'}</div><div class="text">html ${n}</div></div></div>`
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
