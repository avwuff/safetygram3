import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { detectFormat } from '../src/import/detect.ts'
import { ImportManager, type StartImport } from '../src/import/manager.ts'
import { v2Content } from '../src/import/sgv2.ts'
import { attributeSenders, listedChatTypes, openTgHtml, parseHtmlDate, parseHtmlPage, splitViaBot } from '../src/import/tghtml.ts'
import { convertExportMessage, mapExportChat, parsePeerId } from '../src/import/tgjson.ts'
import { SYNTHETIC_USER_BASE, syntheticChatId, syntheticUserId } from '../src/import/util.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { V1_STICKER_REMOTE, V2_PHOTO_BYTES, writeV1Backup, writeV2Dump } from './fixtures/legacy.ts'
import { tempDir, testServices } from './helpers.ts'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'import')
const td = serverToTdMessageId

function treeHash(dir: string): string {
  const h = crypto.createHash('sha256')
  const walk = (d: string) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n)
      const st = fs.statSync(p)
      if (st.isDirectory()) walk(p)
      else h.update(`${path.relative(dir, p)}|${st.mtimeMs}|`).update(fs.readFileSync(p))
    }
  }
  walk(dir)
  return h.digest('hex')
}

function setup(opts: { loggedIn?: boolean } = {}) {
  const base = testServices()
  const importsDir = tempDir('sg-imports-')
  fs.cpSync(FIXTURES, importsDir, { recursive: true })
  writeV1Backup(path.join(importsDir, 'sg-v1'))
  writeV2Dump(path.join(importsDir, 'sg-v2-dump'))
  writeV2Dump(path.join(importsDir, 'sg-v2-gz'), { gzip: true })
  const svc = { ...base, cfg: { ...base.cfg, importsDir } }
  if (opts.loggedIn !== false) {
    svc.db.prepare('UPDATE accounts SET tg_user_id = 1001 WHERE account_id = 1').run()
    svc.merge.observeUser(1, svc.merge.liveSource(1), { userId: 1001, firstName: 'Alice', lastName: 'Tester' }, 1_600_000_000_000)
  }
  const mgr = new ImportManager(svc)
  const run = async (req: Omit<StartImport, 'accountId'> & { accountId?: number }) => {
    const job = await mgr.start({ accountId: 1, ...req })
    await mgr.idle()
    return mgr.get(job.id)!
  }
  const msg = (chatId: number, serverId: number) =>
    svc.db.prepare('SELECT * FROM messages WHERE account_id = 1 AND chat_id = ? AND message_id = ?').get(chatId, td(serverId)) as
      | Record<string, unknown>
      | undefined
  const count = (sql: string, ...a: unknown[]) => (svc.db.prepare(sql).get(...a) as { c: number }).c
  return { svc, mgr, run, importsDir, msg, count }
}

describe('format detection', () => {
  it('recognizes every fixture format', () => {
    const { importsDir, mgr } = setup()
    expect(detectFormat(path.join(importsDir, 'tg-json-full'))).toBe('tg_export_json')
    expect(detectFormat(path.join(importsDir, 'tg-json-single', 'result.json'))).toBe('tg_export_json')
    expect(detectFormat(path.join(importsDir, 'tg-html-chat'))).toBe('tg_export_html')
    expect(detectFormat(path.join(importsDir, 'sg-v1'))).toBe('sg_v1')
    expect(detectFormat(path.join(importsDir, 'sg-v2-dump'))).toBe('sg_v2')
    expect(detectFormat(path.join(importsDir, 'sg-v2-gz'))).toBe('sg_v2')
    const found = mgr.candidates().map((c) => `${c.path}:${c.format}`)
    expect(found).toEqual(
      expect.arrayContaining([
        'sg-v1:sg_v1',
        'sg-v2-dump:sg_v2',
        'sg-v2-gz:sg_v2',
        'tg-html-chat:tg_export_html',
        'tg-html-legacy:tg_export_html',
        'tg-json-full:tg_export_json',
        'tg-json-single:tg_export_json',
      ]),
    )
  })

  it('refuses paths outside the imports directory', async () => {
    const { mgr } = setup()
    await expect(mgr.start({ accountId: 1, path: '../../etc' })).rejects.toThrow()
    await expect(mgr.start({ accountId: 1, path: FIXTURES })).rejects.toThrow(/in the imports folder/)
  })
})

describe('Telegram JSON export', () => {
  it('maps ids, peers and chat types', () => {
    expect(parsePeerId('user123')).toEqual({ userId: 123 })
    expect(parsePeerId('channel456')).toEqual({ chatId: -1_000_000_000_456 })
    expect(mapExportChat('personal_chat', 5, 1)).toEqual({ chatId: 5, kind: 'private', peerUserId: 5 })
    expect(mapExportChat('private_group', 3003, 1)).toEqual({ chatId: -3003, kind: 'basic_group', peerUserId: null })
    expect(mapExportChat('public_supergroup', 77, 1)?.chatId).toBe(-1_000_000_000_077)
    expect(mapExportChat('private_channel', 77, 1)?.kind).toBe('channel')
    const m = convertExportMessage(
      { id: 9, type: 'message', date_unixtime: '100', from: 'X', from_id: 'user7', text: ['a', { type: 'bold', text: 'b' }], reply_to_message_id: 8 },
      7,
      1,
      '/nonexistent',
    )!
    expect(m.rec).toMatchObject({ messageId: td(9), date: 100, senderUserId: 7, text: 'ab', replyTo: { chatId: 7, messageId: td(8) }, isOutgoing: false })
  })

  it('imports a full export: chats, messages, media, deleted accounts', async () => {
    const { svc, run, msg, count, importsDir } = setup()
    const before = treeHash(importsDir)
    const job = await run({ path: 'tg-json-full' })
    expect(job.state).toBe('done')
    expect(job.format).toBe('tg_export_json')
    const c = job.progress!.counts
    expect(c.messagesNew).toBe(11)
    expect(job.subject).toBeNull() // several chats
    expect(c.mediaCopied).toBe(3) // photo, sticker, sticker thumbnail
    expect(c.mediaMissing).toBe(2) // "File not included" photo and PDF
    expect(c.errors, job.progress!.lastErrors.join(' | ')).toBe(0)

    const chats = svc.db.prepare('SELECT chat_id, kind, title FROM chats WHERE account_id = 1 ORDER BY chat_id').all()
    expect(chats).toEqual([
      { chat_id: -1_000_000_005_005, kind: 'channel', title: 'News Channel' },
      { chat_id: -3003, kind: 'basic_group', title: 'Test Group' },
      { chat_id: 2002, kind: 'private', title: 'Bob Builder' },
    ])
    expect(msg(2002, 1)).toMatchObject({ text: 'Hello Alice', sender_user_id: 2002, is_outgoing: 0, date: 1609495200 })
    expect(msg(2002, 2)).toMatchObject({ text: 'Hi Bob!', is_outgoing: 1, edited_at: 1609495500, reply_to_message_id: td(1) })
    expect(JSON.parse(String(msg(2002, 6)!.forward_json))).toMatchObject({ name: 'Carol Channel' })
    expect(msg(2002, 7)).toMatchObject({ kind: 'call', is_outgoing: 1 })
    expect(JSON.parse(String(msg(2002, 7)!.extra_json))).toMatchObject({ scope: 'private', outcome: 'answered', duration: 42 })
    expect(msg(2002, 5)).toMatchObject({ kind: 'sticker', text: '😀' })
    expect(msg(-1_000_000_005_005, 100)).toMatchObject({ sender_chat_id: -1_000_000_005_005 })

    // The photo's bytes were copied into the store and marked verified.
    const photo = svc.db
      .prepare('SELECT m.* FROM media m JOIN message_media mm ON mm.media_id = m.id WHERE mm.message_rowid = ?')
      .get(msg(2002, 3)!.id) as Record<string, unknown>
    expect(photo).toMatchObject({ state: 'stored', verified: 1, kind: 'photo', width: 800 })
    expect(fs.readFileSync(svc.media.filePath(photo.id as number)!.path, 'utf8')).toBe('synthetic-photo-1')

    // Identities: self from personal_information, contact, deleted account noted silently.
    expect(svc.db.prepare('SELECT username, phone FROM users WHERE user_id = 1001').get()).toEqual({ username: 'alice_test', phone: '15550100' })
    expect(svc.db.prepare('SELECT first_name, last_name, is_contact FROM users WHERE user_id = 2002').get()).toEqual({
      first_name: 'Bob',
      last_name: 'Builder',
      is_contact: 1,
    })
    expect(svc.db.prepare('SELECT deleted_how FROM users WHERE user_id = 4004').get()).toEqual({ deleted_how: 'imported' })
    const ev = svc.db.prepare("SELECT silent FROM events WHERE kind = 'account_deleted' AND user_id = 4004").get() as { silent: number }
    expect(ev.silent).toBe(1)
    expect(svc.sent).toHaveLength(0)

    // Provenance and the read-only originals.
    expect(count('SELECT count(*) AS c FROM message_sources WHERE source_id = ?', job.id)).toBe(11)
    expect(treeHash(importsDir)).toBe(before)
  })

  it('is idempotent and dedups overlapping exports', async () => {
    const { svc, run, msg, count } = setup()
    const first = await run({ path: 'tg-json-full' })
    const mediaRows = count('SELECT count(*) AS c FROM media')
    const again = await run({ path: 'tg-json-full' })
    expect(again.id).toBe(first.id) // same backup → same source row
    expect(again.progress!.counts).toMatchObject({ messagesNew: 0, messagesMerged: 0, messagesDuplicate: 11, mediaCopied: 0 })
    expect(count('SELECT count(*) AS c FROM media')).toBe(mediaRows)
    expect(count('SELECT count(*) AS c FROM sources')).toBe(2) // live + this import

    const single = await run({ path: 'tg-json-single' })
    expect(single.id).not.toBe(first.id)
    expect(single.progress!.counts).toMatchObject({ messagesNew: 1, messagesDuplicate: 2 })
    expect(msg(2002, 8)).toMatchObject({ text: 'a later message, edited', edited_at: 1609500600 })
    expect(count('SELECT count(*) AS c FROM messages')).toBe(12)
    expect(count('SELECT count(*) AS c FROM message_versions mv JOIN messages m ON m.id = mv.message_rowid WHERE m.message_id = ?', td(7))).toBe(1)
    void svc
  })

  it('merges into messages already logged live', async () => {
    const { svc, run, msg } = setup()
    const live = svc.merge.liveSource(1)
    svc.merge.upsertMessage(1, live, {
      chatId: 2002,
      messageId: td(1),
      date: 1609495200,
      senderUserId: 2002,
      isOutgoing: false,
      kind: 'text',
      text: 'Hello Alice',
      media: [],
    })
    // Logged live after an edit the export doesn't know about.
    svc.merge.upsertMessage(1, live, {
      chatId: 2002,
      messageId: td(2),
      date: 1609495260,
      senderUserId: 1001,
      isOutgoing: true,
      kind: 'text',
      text: 'Hi Bob!!! (edited again)',
      editDate: 1609499000,
      media: [],
    })
    svc.merge.markDeleted(1, 2002, [td(1)], 'live_update', 1_700_000_000_000)
    const job = await run({ path: 'tg-json-full' })
    expect(job.progress!.counts).toMatchObject({ messagesNew: 9, messagesMerged: 1, messagesDuplicate: 1 })
    expect(msg(2002, 1)).toMatchObject({ deleted_how: 'live_update', deleted_at: 1_700_000_000_000 })
    const versions = svc.db
      .prepare('SELECT text FROM message_versions WHERE message_rowid = ? ORDER BY version_at')
      .all(msg(2002, 2)!.id as number)
      .map((v) => (v as { text: string }).text)
    expect(versions).toEqual(['Hi Bob!', 'Hi Bob!!! (edited again)'])
    expect(msg(2002, 2)!.text).toBe('Hi Bob!!! (edited again)')
  })

  it('refuses an export of a different account', async () => {
    const { svc, run } = setup()
    svc.db.prepare('UPDATE accounts SET tg_user_id = 9999 WHERE account_id = 1').run()
    const job = await run({ path: 'tg-json-full' })
    expect(job.state).toBe('failed')
    expect(job.error).toMatch(/belongs to Telegram user 1001/)
  })
})

describe('Telegram HTML export', () => {
  it('parses pages: senders, joined messages, dates, media, service', () => {
    expect(parseHtmlDate('01.01.2021 11:01:00 UTC+01:00')).toBe(1609495260)
    const dir = path.join(FIXTURES, 'tg-html-chat')
    const p = parseHtmlPage(fs.readFileSync(path.join(dir, 'messages.html'), 'utf8'), dir)
    expect(p.title).toBe('Bob Builder')
    const byId = new Map(p.messages.map((m) => [m.serverId, m]))
    expect([...byId.keys()]).toEqual([1, 2, 9, 20, 21, 22, 24])
    expect(byId.get(2)).toMatchObject({ from: 'Alice Tester', text: 'Hi Bob!', replyTo: 1, date: 1609495260 })
    expect(byId.get(9)).toMatchObject({ kind: 'photo', text: 'new photo & caption\nsecond line' })
    expect(byId.get(9)!.media[0]!.localPath).toMatch(/photo_9/)
    expect(byId.get(20)).toMatchObject({ from: 'Bob Builder', text: 'joined message from Bob' })
    expect(byId.get(21)).toMatchObject({ service: true, text: 'Alice Tester pinned a message' })
    expect(byId.get(22)).toMatchObject({ from: 'Alice Tester', forwardedFrom: 'Carol Channel', text: 'forwarded via html' })
    expect(byId.get(24)!.kind).toBe('video')
    expect(byId.get(24)!.media[0]!.localPath).toBeNull()
    const p2 = parseHtmlPage(fs.readFileSync(path.join(dir, 'messages2.html'), 'utf8'), dir, p.lastFrom)
    expect(p2.messages[0]).toMatchObject({ serverId: 25, from: 'Bob Builder', replyTo: 20 })
  })

  it('files animated and video stickers as stickers, not photos or videos', () => {
    const block = (id: number, cls: string, href: string, title: string) => `
       <div class="message default clearfix" id="message${id}"><div class="body">
        <div class="pull_right date details" title="01.01.2021 10:00:00 UTC+00:00">10:00</div>
        <div class="from_name">Alice Tester</div>
        <div class="media_wrap clearfix"><a class="media clearfix pull_left block_link ${cls}" href="${href}">
         <div class="fill pull_left"></div><div class="body"><div class="title bold">${title}</div><div class="status details">😀, 40.1 KB</div></div></a></div></div></div>`
    const page = `<html><body><div class="page_header"><div class="content"><div class="text bold">Alice Tester</div></div></div><div class="history">
      ${block(1, 'media_photo', 'stickers/AnimatedSticker.tgs', 'Sticker')}
      ${block(2, 'media_video', 'stickers/sticker.webm', 'Sticker')}
      ${block(3, 'media_video', 'video_files/clip.mp4', 'Video file')}
      </div></body></html>`
    const [a, b, c] = parseHtmlPage(page, FIXTURES).messages
    expect([a!.kind, a!.media[0]!.kind]).toEqual(['sticker', 'sticker'])
    expect([b!.kind, b!.media[0]!.kind]).toEqual(['sticker', 'sticker'])
    expect(c!.kind).toBe('video')
  })

  it('"Name via @bot" is that person, sending through the bot', () => {
    expect(splitViaBot('Alice Tester via @gif')).toEqual({ name: 'Alice Tester', viaBot: '@gif' })
    expect(splitViaBot('Alice Tester')).toEqual({ name: 'Alice Tester', viaBot: null })
    const page = (from: string) => `<html><body><div class="page_header"><div class="content"><div class="text bold">Alice Tester</div></div></div>
      <div class="history">
       <div class="message default clearfix" id="message5"><div class="body">
        <div class="pull_right date details" title="01.01.2021 10:00:00 UTC+00:00">10:00</div>
        <div class="from_name">${from}</div><div class="text">look</div></div></div>
       <div class="message default clearfix joined" id="message6"><div class="body">
        <div class="pull_right date details" title="01.01.2021 10:01:00 UTC+00:00">10:01</div><div class="text">again</div></div></div>
      </div></body></html>`
    for (const from of ['Alice Tester via @gif', 'Alice Tester <span class="details">via @gif</span>']) {
      const [a, b] = parseHtmlPage(page(from), FIXTURES).messages
      expect(a).toMatchObject({ from: 'Alice Tester', extra: { viaBot: '@gif' } })
      expect(b).toMatchObject({ from: 'Alice Tester', extra: null })
    }
  })

  it('attaches to the chat already imported from JSON and dedups by id', async () => {
    const { run, msg, count } = setup()
    await run({ path: 'tg-json-full' })
    const job = await run({ path: 'tg-html-chat' })
    expect(job.state).toBe('done')
    expect(job.progress!.counts).toMatchObject({ messagesNew: 6, messagesDuplicate: 2, mediaCopied: 1, mediaMissing: 1 })
    // A single personal chat: the job names it and its person (for rename/merge offers).
    expect(job.subject).toMatchObject({ chatId: 2002, peer: { userId: 2002 } })
    expect(msg(2002, 20)).toMatchObject({ sender_user_id: 2002, is_outgoing: 0 })
    expect(msg(2002, 22)).toMatchObject({ sender_user_id: 1001, is_outgoing: 1 })
    expect(msg(2002, 25)).toMatchObject({ sender_user_id: 2002, text: 'continues on page two' })
    expect(count('SELECT count(*) AS c FROM chats')).toBe(3)
  })

  /**
   * Bob's chat as the live log has it, now under another name (and, with
   * `oldName`, once called "Bob Builder" as the export does): these fixture
   * messages, their dates moved by `shift` seconds and ids by `idOffset`.
   */
  function seedKnownChat(svc: ReturnType<typeof setup>['svc'], importsDir: string, opts: { shift?: number; idOffset?: number; oldName?: boolean; only?: number } = {}) {
    const live = svc.merge.liveSource(1)
    if (opts.oldName !== false) svc.merge.observeUser(1, live, { userId: 2002, firstName: 'Bob', lastName: 'Builder' }, 1_500_000_000_000)
    svc.merge.observeUser(1, live, { userId: 2002, firstName: 'Robert', lastName: 'B.' }, 1_600_000_000_000)
    svc.merge.observeChat(1, live, { chatId: 2002, kind: 'private', peerUserId: 2002 }, 1_600_000_000_000)
    const dir = path.join(importsDir, 'tg-html-chat')
    const msgs = parseHtmlPage(fs.readFileSync(path.join(dir, 'messages.html'), 'utf8'), dir)
      .messages.filter((m) => !m.service && m.date !== null)
      .slice(0, opts.only)
    for (const m of msgs) {
      svc.merge.upsertMessage(1, live, {
        chatId: 2002,
        messageId: td(m.serverId + (opts.idOffset ?? 0)),
        date: m.date! + (opts.shift ?? 0),
        senderUserId: 2002,
        isOutgoing: false,
        kind: m.kind,
        text: `live copy ${m.serverId}`,
        replyTo: null,
        forward: null,
        extra: null,
        media: [],
      })
    }
    return msgs.length
  }

  it('finds the known chat by an earlier name and its messages', async () => {
    const { svc, run, count, importsDir } = setup()
    const known = seedKnownChat(svc, importsDir)
    expect(known).toBeGreaterThanOrEqual(3)
    const job = await run({ path: 'tg-html-chat' })
    expect(job.state).toBe('done')
    expect(job.progress!.warnings.join(' ')).toMatch(/1 chat\(s\) matched/)
    expect(count('SELECT count(*) AS c FROM chats')).toBe(1)
    expect(count('SELECT count(*) AS c FROM messages WHERE chat_id <> 2002')).toBe(0)
    expect(job.progress!.counts.messagesNew).toBe(8 - known)
  })

  it('allows one consistent time-zone shift, but not different ids', async () => {
    const shifted = setup()
    seedKnownChat(shifted.svc, shifted.importsDir, { shift: 3 * 3600 })
    await shifted.run({ path: 'tg-html-chat' })
    expect(shifted.count('SELECT count(*) AS c FROM messages WHERE chat_id <> 2002')).toBe(0)

    const other = setup()
    seedKnownChat(other.svc, other.importsDir, { idOffset: 1000, oldName: false })
    await other.run({ path: 'tg-html-chat' })
    expect(other.count('SELECT count(*) AS c FROM messages WHERE chat_id <> 2002')).toBe(8)
  })

  it('finds the known person by a name they had before, or one you set, even without shared messages', async () => {
    const before = setup()
    before.svc.merge.observeUser(1, before.svc.merge.liveSource(1), { userId: 2002, firstName: 'BOB', lastName: 'builder' }, 1_500_000_000_000)
    seedKnownChat(before.svc, before.importsDir, { idOffset: 1000, oldName: false })
    await before.run({ path: 'tg-html-chat' })
    expect(before.count('SELECT count(*) AS c FROM messages WHERE chat_id <> 2002')).toBe(0)

    const custom = setup()
    seedKnownChat(custom.svc, custom.importsDir, { idOffset: 1000, oldName: false })
    custom.svc.db.prepare("UPDATE users SET custom_name = 'Bob Builder' WHERE user_id = 2002").run()
    await custom.run({ path: 'tg-html-chat' })
    expect(custom.count('SELECT count(*) AS c FROM messages WHERE chat_id <> 2002')).toBe(0)
  })

  it('two real people with that name: neither is picked', async () => {
    const { svc, run, count } = setup()
    const live = svc.merge.liveSource(1)
    for (const id of [2002, 2003]) {
      svc.merge.observeUser(1, live, { userId: id, firstName: 'Bob', lastName: 'Builder' }, 1_600_000_000_000)
      svc.merge.observeChat(1, live, { chatId: id, kind: 'private', peerUserId: id }, 1_600_000_000_000)
    }
    const job = await run({ path: 'tg-html-chat' })
    expect(job.progress!.warnings.join(' ')).toMatch(/Several known chats/)
    expect(count('SELECT count(*) AS c FROM messages WHERE chat_id IN (2002, 2003)')).toBe(0)
  })

  it('a person who already has more than 75% of the messages is the one, whatever the name', async () => {
    const { svc, run, count, importsDir } = setup()
    seedKnownChat(svc, importsDir, { oldName: false })
    const job = await run({ path: 'tg-html-chat' })
    expect(job.state).toBe('done')
    expect(count('SELECT count(*) AS c FROM messages WHERE chat_id <> 2002')).toBe(0)
    expect(job.progress!.warnings.join(' ')).toMatch(/1 personal chat\(s\) with a different name were matched to a known person/)
  })

  it('with fewer shared messages, the name must be one the chat has had', async () => {
    const { svc, run, count, importsDir } = setup()
    const dir = path.join(importsDir, 'tg-html-chat')
    const all = parseHtmlPage(fs.readFileSync(path.join(dir, 'messages.html'), 'utf8'), dir).messages.filter((m) => !m.service && m.date !== null).length
    const known = seedKnownChat(svc, importsDir, { oldName: false, only: Math.floor(all * 0.75) })
    expect(known).toBeGreaterThanOrEqual(3)
    const job = await run({ path: 'tg-html-chat' })
    expect(job.state).toBe('done')
    expect(count('SELECT count(*) AS c FROM messages WHERE chat_id <> 2002')).toBe(8)
    expect(job.progress!.warnings.join(' ')).not.toMatch(/matched|put with/)
  })

  it('creates a placeholder chat and identity when nothing matches', async () => {
    const { svc, run, count } = setup({ loggedIn: false })
    const job = await run({ path: 'tg-html-chat' })
    expect(job.state).toBe('done')
    expect(job.progress!.warnings.join(' ')).toMatch(/not signed in/)
    const chat = svc.db.prepare('SELECT chat_id, kind, peer_user_id FROM chats').get() as { chat_id: number; kind: string; peer_user_id: number }
    expect(chat.kind).toBe('private')
    expect(chat.chat_id).toBeGreaterThanOrEqual(SYNTHETIC_USER_BASE)
    expect(job.subject?.peer).toMatchObject({ userId: chat.peer_user_id, placeholder: true })
    expect(svc.db.prepare('SELECT first_name, last_name FROM users WHERE user_id = ?').get(chat.peer_user_id)).toEqual({
      first_name: 'Bob',
      last_name: 'Builder',
    })
    expect(count('SELECT count(*) AS c FROM messages')).toBe(8)
    // The other speaker in a two-person chat is the account owner.
    expect(count('SELECT count(*) AS c FROM messages WHERE is_outgoing = 1')).toBe(2)
  })
})

describe('Telegram HTML export: chat list', () => {
  type Line = [id: number, from: string, text: string]
  const page = (title: string, lines: Line[]) =>
    `<html><body><div class="page_header"><div class="content"><div class="text bold">${title}</div></div></div><div class="history">${lines
      .map(
        ([id, from, text], i) => `<div class="message default clearfix" id="message${id}"><div class="body">
          <div class="pull_right date details" title="01.03.2021 10:${String(i + 10)}:00 UTC+00:00">10:${i + 10}</div>
          <div class="from_name">${from}</div><div class="text">${text}</div></div></div>`,
      )
      .join('\n')}</div></body></html>`
  const CHATS: { dir: string; type: string; title: string; lines: Line[] }[] = [
    // Private, but the other person also appears under an older name: from the messages alone it looks like a group.
    { dir: 'chat_0001', type: 'private', title: 'Dana Smith', lines: [[101, 'Alice Tester', 'hi'], [102, 'Dana Smith', 'hello'], [103, 'Dana S.', 'from my old name']] },
    // A channel only it posts in: from the messages alone it looks like a private chat.
    { dir: 'chat_0002', type: 'channel', title: 'News Feed', lines: [[1, 'News Feed', 'first post'], [2, 'News Feed', 'second post']] },
    { dir: 'chat_0003', type: 'group', title: 'Book Club', lines: [[301, 'Alice Tester', 'chapter 3?'], [302, 'Erin Reader', 'yes'], [303, 'Frank Reader', 'agreed']] },
  ]
  /** A full HTML export in `root`, with or without its chat list. */
  function writeExport(root: string, opts: { list?: boolean; extra?: boolean } = {}) {
    fs.mkdirSync(path.join(root, 'lists'), { recursive: true })
    fs.writeFileSync(path.join(root, 'export_results.html'), '<html><body></body></html>')
    for (const c of CHATS) {
      fs.mkdirSync(path.join(root, 'chats', c.dir), { recursive: true })
      const lines = opts.extra && c.dir === 'chat_0001' ? [...c.lines, [104, 'Dana Smith', 'one more'] as Line] : c.lines
      fs.writeFileSync(path.join(root, 'chats', c.dir, 'messages.html'), page(c.title, lines))
    }
    const entries = CHATS.map(
      (c) => `<a class="entry block_link clearfix" href="../chats/${c.dir}/messages.html#allow_back"><div class="body">
        <div class="pull_right info details">${c.type}</div><div class="name bold">${c.title}</div>
        <div class="details_entry details">${c.lines.length} messages</div></div></a>`,
    )
    const list = path.join(root, 'lists', 'chats.html')
    if (opts.list === false) fs.rmSync(list, { force: true })
    else fs.writeFileSync(list, `<html><body><div class="entry_list">${entries.join('\n')}</div></body></html>`)
  }
  type ChatRow = { chat_id: number; kind: string; title: string | null; peer_user_id: number | null; message_count: number }

  it('reads the chat list', () => {
    const { importsDir } = setup()
    const root = path.join(importsDir, 'tg-html-full')
    writeExport(root)
    expect(Object.fromEntries(listedChatTypes(root))).toEqual({ chat_0001: 'private', chat_0002: 'channel', chat_0003: 'group' })
    writeExport(root, { list: false })
    expect(listedChatTypes(root).size).toBe(0)
  })

  it('makes each chat the type the list gives', async () => {
    const { svc, run, count, importsDir } = setup()
    writeExport(path.join(importsDir, 'tg-html-full'))
    expect((await run({ path: 'tg-html-full' })).state).toBe('done')
    const chats = svc.db.prepare('SELECT chat_id, kind, title, peer_user_id, message_count FROM chats').all() as ChatRow[]
    const dana = chats.find((c) => c.kind === 'private')!
    expect(chats.map((c) => c.kind).sort()).toEqual(['basic_group', 'channel', 'private'])
    expect(chats.find((c) => c.kind === 'channel')).toMatchObject({ title: 'News Feed', peer_user_id: null, message_count: 2 })
    expect(chats.find((c) => c.kind === 'basic_group')).toMatchObject({ title: 'Book Club', message_count: 3 })
    expect(dana).toMatchObject({ title: null, message_count: 3 })
    // Both of Dana's names are Dana; the account's message is outgoing.
    expect(count('SELECT count(*) AS c FROM messages WHERE chat_id = ? AND is_outgoing = 0 AND sender_user_id = ?', dana.chat_id, dana.peer_user_id)).toBe(2)
    expect(count('SELECT count(*) AS c FROM messages WHERE chat_id = ? AND is_outgoing = 1 AND sender_user_id = 1001', dana.chat_id)).toBe(1)
  })

  for (const again of ['the same backup', 'a newer backup'] as const) {
    it(`importing ${again} with its list makes a chat taken for a group the private chat`, async () => {
      const { svc, run, count, importsDir } = setup()
      // Imported before Safetygram read the list: three names made Dana's chat a group.
      writeExport(path.join(importsDir, 'tg-html-full'), { list: false })
      const first = await run({ path: 'tg-html-full' })
      const group = svc.db.prepare("SELECT chat_id, kind, title, peer_user_id, message_count FROM chats WHERE title = 'Dana Smith'").get() as ChatRow
      expect(group).toMatchObject({ kind: 'basic_group', message_count: 3 })
      const placeholders = (svc.db.prepare('SELECT DISTINCT sender_user_id AS id FROM messages WHERE chat_id = ? AND is_outgoing = 0').all(group.chat_id) as { id: number }[]).map((r) => r.id)
      expect(placeholders).toHaveLength(2)

      const second = again === 'the same backup' ? 'tg-html-full' : 'tg-html-full-2'
      writeExport(path.join(importsDir, second), { extra: again === 'a newer backup' })
      const job = await run({ path: second })
      expect(job.state).toBe('done')
      expect(job.id === first.id).toBe(again === 'the same backup')
      expect(count("SELECT count(*) AS c FROM chats WHERE kind = 'basic_group' AND title = 'Dana Smith'")).toBe(0)
      expect(count('SELECT count(*) AS c FROM chats WHERE chat_id = ?', group.chat_id)).toBe(0)
      const dana = svc.db.prepare("SELECT chat_id, kind, title, peer_user_id, message_count FROM chats WHERE kind = 'private'").all() as ChatRow[]
      expect(dana).toHaveLength(1)
      const n = again === 'a newer backup' ? 4 : 3
      expect(dana[0]).toMatchObject({ message_count: n })
      expect(count('SELECT count(*) AS c FROM messages')).toBe(n + 2 + 3)
      expect(count('SELECT count(*) AS c FROM messages WHERE chat_id = ? AND is_outgoing = 0 AND sender_user_id = ?', dana[0]!.chat_id, dana[0]!.peer_user_id)).toBe(n - 1)
      // The placeholder named like the chat is now Dana; a link to the old group finds the private chat.
      expect(svc.merge.userId(placeholders[0]!)).toBe(dana[0]!.peer_user_id)
      expect(svc.merge.chatId(1, group.chat_id)).toBe(dana[0]!.chat_id)
      expect(count("SELECT count(*) AS c FROM chats WHERE kind = 'basic_group' AND title = 'Book Club'")).toBe(1)
      // The channel, taken for a private chat with "News Feed", is a channel again.
      expect(svc.db.prepare("SELECT kind, peer_user_id, message_count FROM chats WHERE title = 'News Feed'").all()).toEqual([{ kind: 'channel', peer_user_id: null, message_count: 2 }])
      expect(count('SELECT count(*) AS c FROM chats')).toBe(3)

      // Once more changes nothing.
      const third = await run({ path: second })
      expect(third.progress!.counts).toMatchObject({ messagesNew: 0, messagesMerged: 0 })
    })
  }
})

describe('Telegram HTML export: old layout, owner under another name', () => {
  // tg-html-legacy: an old Telegram Desktop export (no time zone in dates) of a
  // chat with "Dana Example". The owner appears under two names (renamed), neither
  // of them the account's; each sender has a consistent userpicN colour class.
  const OWN = [502, 503, 504, 506, 507]
  const PEER = [500, 501, 505]
  const PEER_NAME = 'Dana Example'

  it('reads avatars and tells the owner apart by them', () => {
    const dir = path.join(FIXTURES, 'tg-html-legacy')
    const p = parseHtmlPage(fs.readFileSync(path.join(dir, 'messages.html'), 'utf8'), dir)
    expect(p.title).toBe(PEER_NAME)
    const byId = new Map(p.messages.map((m) => [m.serverId, m]))
    expect(byId.get(500)).toMatchObject({ from: PEER_NAME, pic: 'userpic5' })
    expect(byId.get(501)).toMatchObject({ from: PEER_NAME, pic: null })
    // The forwarded message's inner avatar is not the sender's.
    expect(byId.get(504)).toMatchObject({ pic: 'userpic3', forwardedFrom: PEER_NAME })
    const senders = new Map<string, Set<string>>()
    for (const m of p.messages) if (m.from) senders.set(m.from, new Set([...(senders.get(m.from) ?? []), ...(m.pic ? [m.pic] : [])]))
    expect(senders.size).toBe(3)
    const who = attributeSenders(PEER_NAME, senders, 'Alice Tester')
    expect(who.rule).toBe('userpic')
    expect([...who.owners].sort()).toEqual(['Quill Renamed', 'Quill ✨ 🐾'])
    expect([...who.peers]).toEqual([PEER_NAME])
  })

  it('falls back to the account name, then to the two-names rule', () => {
    const noPics = new Map([
      ['Peer', new Set<string>()],
      ['Me', new Set<string>()],
    ])
    expect(attributeSenders('Peer', noPics, 'Me')).toMatchObject({ rule: 'name', owners: new Set(['Me']) })
    expect(attributeSenders('Peer', noPics, 'Somebody else')).toMatchObject({ rule: 'two-names', owners: new Set(['Me']) })
    expect(attributeSenders('Peer', noPics, null)).toMatchObject({ rule: 'two-names', owners: new Set(['Me']) })
    // A group: three colours, or a title that is nobody's name.
    const group = new Map([
      ['Peer', new Set(['userpic1'])],
      ['Me', new Set(['userpic2'])],
      ['Third', new Set(['userpic3'])],
    ])
    expect(attributeSenders('Peer', group, null)).toMatchObject({ rule: null, owners: new Set() })
    expect(attributeSenders('Peer', group, 'Me')).toMatchObject({ rule: 'name', owners: new Set(['Me']) })
    expect(attributeSenders('Club', new Map([...group].slice(0, 2)), null)).toMatchObject({ rule: null })
  })

  it('imports it as a private chat with the owner messages outgoing', async () => {
    const { svc, run, count } = setup()
    const job = await run({ path: 'tg-html-legacy' })
    expect(job.state).toBe('done')
    const chat = svc.db.prepare('SELECT chat_id, kind, peer_user_id FROM chats').get() as { chat_id: number; kind: string; peer_user_id: number }
    expect(chat).toMatchObject({ kind: 'private', chat_id: chat.peer_user_id })
    const rows = svc.db.prepare('SELECT message_id, sender_user_id, is_outgoing FROM messages ORDER BY message_id').all() as {
      message_id: number
      sender_user_id: number
      is_outgoing: number
    }[]
    expect(rows.map((r) => r.message_id)).toEqual([...OWN, ...PEER].sort((a, b) => a - b).map(td))
    for (const r of rows) {
      const own = OWN.map(td).includes(r.message_id)
      expect(r).toMatchObject({ is_outgoing: own ? 1 : 0, sender_user_id: own ? 1001 : chat.peer_user_id })
    }
    expect(count('SELECT count(*) AS c FROM chats')).toBe(1)
  })

  it('re-importing corrects an earlier wrong attribution without duplicating', async () => {
    const { svc, run, count, importsDir } = setup()
    // What the old importer made of it: no sender matched the account's name, so
    // three speakers made it a placeholder group with every message incoming.
    const reader = await openTgHtml({ path: path.join(importsDir, 'tg-html-legacy') })
    const sourceId = Number(
      svc.db
        .prepare(
          `INSERT INTO sources (account_id, kind, label, path, fingerprint, started_at, finished_at, state, options_json)
           VALUES (1, 'tg_export_html', ?, 'tg-html-legacy', ?, 1, 2, 'done', ?)`,
        )
        .run(reader.label, reader.fingerprint, JSON.stringify({ path: 'tg-html-legacy', format: 'tg_export_html' })).lastInsertRowid,
    )
    const oldChat = syntheticChatId(`html|${PEER_NAME}`)
    svc.merge.observeChat(1, sourceId, { chatId: oldChat, kind: 'basic_group', peerUserId: null, title: PEER_NAME }, 1)
    const dir = path.join(importsDir, 'tg-html-legacy')
    for (const m of parseHtmlPage(fs.readFileSync(path.join(dir, 'messages.html'), 'utf8'), dir).messages) {
      const sender = syntheticUserId(`html|${oldChat}|${m.from}`)
      svc.merge.observeUser(1, sourceId, { userId: sender, userType: 'unknown', firstName: m.from }, 1)
      svc.merge.upsertMessage(1, sourceId, {
        chatId: oldChat,
        messageId: td(m.serverId),
        date: m.date!,
        senderUserId: sender,
        isOutgoing: false,
        kind: m.kind,
        text: m.text,
        replyTo: null,
        forward: null,
        extra: null,
        media: m.media,
      })
    }
    expect(count('SELECT count(*) AS c FROM messages')).toBe(8)
    expect(count('SELECT count(*) AS c FROM messages WHERE is_outgoing = 1')).toBe(0)

    const job = await run({ path: 'tg-html-legacy' })
    expect(job.id).toBe(sourceId) // same backup, same source row: not a no-op
    expect(job.state).toBe('done')
    expect(job.progress!.counts).toMatchObject({ messages: 8, messagesNew: 0 })
    expect(job.progress!.counts.messagesMerged).toBeGreaterThan(0)
    expect(count('SELECT count(*) AS c FROM messages')).toBe(8)
    expect(count('SELECT count(*) AS c FROM chats WHERE chat_id = ?', oldChat)).toBe(0)
    const chat = svc.db.prepare('SELECT chat_id, kind, peer_user_id, message_count FROM chats').get() as {
      chat_id: number
      kind: string
      peer_user_id: number
      message_count: number
    }
    expect(chat).toMatchObject({ kind: 'private', message_count: 8 })
    expect(count('SELECT count(*) AS c FROM messages WHERE chat_id = ?', chat.chat_id)).toBe(8)
    expect(count('SELECT count(*) AS c FROM messages WHERE is_outgoing = 1 AND sender_user_id = 1001')).toBe(OWN.length)
    expect(count('SELECT count(*) AS c FROM messages WHERE is_outgoing = 0 AND sender_user_id = ?', chat.peer_user_id)).toBe(PEER.length)

    // Running it once more changes nothing.
    const again = await run({ path: 'tg-html-legacy' })
    expect(again.progress!.counts).toMatchObject({ messages: 8, messagesNew: 0, messagesMerged: 0, messagesDuplicate: 8 })
  })

  it('does not override the attribution of messages another source also has', () => {
    const { svc } = setup()
    const live = svc.merge.liveSource(1)
    const other = Number(svc.db.prepare("INSERT INTO sources (account_id, kind, started_at, state) VALUES (1, 'tg_export_html', 1, 'done')").run().lastInsertRowid)
    const base = { chatId: 2002, messageId: td(1), date: 1_600_000_000, kind: 'text', text: 'x', replyTo: null, forward: null, extra: null, media: [] }
    svc.merge.upsertMessage(1, live, { ...base, senderUserId: 1001, isOutgoing: true })
    const r = svc.merge.upsertMessage(1, other, { ...base, senderUserId: 2002, isOutgoing: false, reattribute: true })
    expect(r.reattributed).toBe(false)
    expect(svc.db.prepare('SELECT sender_user_id, is_outgoing FROM messages').get()).toEqual({ sender_user_id: 1001, is_outgoing: 1 })
  })
})

describe('Safetygram v1 (SQLite)', () => {
  it('imports users, name history, messages, edits, deletions and cached stickers', async () => {
    const { svc, run, msg } = setup()
    const job = await run({ path: 'sg-v1' })
    expect(job.state).toBe('done')
    expect(job.format).toBe('sg_v1')
    expect(job.progress!.counts).toMatchObject({ messagesNew: 5, deletions: 1, mediaCopied: 1, mediaMissing: 1, errors: 0 })
    expect(job.progress!.warnings.join(' ')).toMatch(/1 files in thumbnails/)
    expect(msg(2002, 1)).toMatchObject({ text: 'v1 hello (edited)', edit_count: 1, date: 1565438460 })
    expect(msg(2002, 2)).toMatchObject({ kind: 'sticker', is_outgoing: 1, sender_user_id: 1001, reply_to_message_id: td(1) })
    expect(msg(2002, 3)).toMatchObject({ kind: 'photo', text: 'v1 caption', deleted_how: 'imported', deleted_at: Date.parse('2019-08-11T00:00:00Z') })
    expect(JSON.parse(String(msg(2002, 4)!.forward_json))).toMatchObject({ type: 'hidden_user', name: 'Hidden Person' })
    expect(msg(2002, 5)).toMatchObject({ kind: 'video' })
    const sticker = svc.db
      .prepare('SELECT m.id, m.state FROM media m JOIN message_media mm ON mm.media_id = m.id WHERE mm.message_rowid = ?')
      .get(msg(2002, 2)!.id) as { id: number; state: string }
    expect(sticker.state).toBe('stored')
    expect(fs.readFileSync(svc.media.filePath(sticker.id)!.path, 'utf8')).toBe('v1-sticker-bytes')
    void V1_STICKER_REMOTE
    // Name history: both names as snapshots, the newer one current.
    const snaps = svc.db.prepare('SELECT first_name FROM user_snapshots WHERE user_id = 2002 ORDER BY observed_at').all()
    expect(snaps.map((s) => (s as { first_name: string }).first_name)).toEqual(['Bobby', 'Bob'])
    expect(svc.db.prepare('SELECT username, bio, phone FROM users WHERE user_id = 2002').get()).toEqual({ username: 'bob_b', bio: 'builder of things', phone: '15550200' })

    const again = await run({ path: 'sg-v1' })
    expect(again.progress!.counts).toMatchObject({ messagesNew: 0, messagesMerged: 0, deletions: 0, mediaCopied: 0 })
  })
})

describe('Safetygram v2 (mongodump)', () => {
  it('converts airgram content', () => {
    const c = v2Content({ _: 'messageText', text: { _: 'formattedText', text: 'hi', entities: [] } })
    expect(c).toMatchObject({ kind: 'text', text: 'hi' })
    const s = v2Content({ _: 'messageSticker', sticker: { _: 'sticker', emoji: 'x', width: 1, height: 1, isAnimated: true, sticker: { _: 'remoteFile', id: 'r', uniqueId: 'u' } } })
    expect(s.kind).toBe('sticker')
    expect(s.media[0]).toMatchObject({ tgUniqueId: 'u', tgRemoteId: 'r', tgFileId: null, mime: 'application/x-tgsticker' })
  })

  it('skips GridFS media with chunks missing instead of storing a broken file', async () => {
    const { run, importsDir } = setup()
    writeV2Dump(path.join(importsDir, 'sg-v2-damaged'), { dropChunk: true })
    const job = await run({ path: 'sg-v2-damaged' })
    expect(job.state).toBe('done')
    expect(job.progress!.counts).toMatchObject({ messagesNew: 5, mediaCopied: 0, errors: 0 })
    expect(job.progress!.counts.mediaMissing).toBeGreaterThan(0)
    expect(job.progress!.warnings.join(' ')).toMatch(/incomplete/)
  })

  for (const variant of ['sg-v2-dump', 'sg-v2-gz']) {
    it(`imports ${variant}: chats, history, GridFS media, edits, deletions`, async () => {
      const { svc, run, msg } = setup()
      const job = await run({ path: variant })
      expect(job.state).toBe('done')
      expect(job.error).toBeNull()
      expect(job.progress!.counts).toMatchObject({ messagesNew: 5, deletions: 1, mediaCopied: 1, errors: 0 })
      expect(msg(2002, 1)).toMatchObject({ text: 'v2 edited', edit_count: 1, sender_user_id: 2002 })
      expect(msg(2002, 2)).toMatchObject({ kind: 'photo', text: 'v2 photo', is_outgoing: 1, sender_user_id: 1001, reply_to_message_id: td(1) })
      expect(msg(2002, 3)).toMatchObject({ deleted_how: 'imported', deleted_at: Date.parse('2020-04-02T00:00:00Z') })
      expect(msg(-1_000_000_000_777, 4)).toMatchObject({ sender_user_id: 2002, text: 'group hello' })
      expect(msg(2002, 5)).toMatchObject({ kind: 'sticker', text: '🎉' })
      // GridFS chunks were reassembled in order; the unique id is kept for live dedup.
      const photo = svc.db
        .prepare("SELECT m.* FROM media m JOIN message_media mm ON mm.media_id = m.id WHERE mm.message_rowid = ? AND mm.role = 'main'")
        .get(msg(2002, 2)!.id) as Record<string, unknown>
      expect(photo).toMatchObject({ tg_unique_id: 'AQAD-big', state: 'stored', verified: 1 })
      expect(fs.readFileSync(svc.media.filePath(photo.id as number)!.path).equals(V2_PHOTO_BYTES)).toBe(true)
      // Group title history.
      const titles = svc.db.prepare('SELECT title FROM chat_snapshots WHERE chat_id = ? ORDER BY observed_at').all(-1_000_000_000_777)
      expect(titles.map((t) => (t as { title: string }).title)).toEqual(['Old Group Name', 'New Group Name'])
      expect(svc.db.prepare('SELECT title FROM chats WHERE chat_id = ?').get(-1_000_000_000_777)).toEqual({ title: 'New Group Name' })

      const again = await run({ path: variant })
      expect(again.id).toBe(job.id)
      expect(again.progress!.counts).toMatchObject({ messagesNew: 0, messagesMerged: 0, deletions: 0, mediaCopied: 0, mediaAlreadyStored: 1 })
    })
  }

  it('dedups v2 against the same messages from a JSON export', async () => {
    const { run, count } = setup()
    await run({ path: 'sg-v2-dump' })
    await run({ path: 'tg-json-full' }) // different message ids: no overlap expected, nothing breaks
    expect(count('SELECT count(*) AS c FROM chats WHERE chat_id = 2002')).toBe(1)
  })
})

describe('job control', () => {
  it('can be cancelled and resumed, and is interrupted by a restart', async () => {
    const { svc, mgr, count } = setup()
    const job = await mgr.start({ accountId: 1, path: 'tg-json-full' })
    expect(mgr.cancel(job.id)).toBe(true)
    await mgr.idle()
    expect(mgr.get(job.id)!.state).toBe('cancelled')
    await expect(mgr.start({ accountId: 1, path: 'tg-json-single' })).resolves.toBeTruthy()
    await mgr.idle()
    const resumed = await mgr.resume(job.id)
    expect(resumed.id).toBe(job.id)
    await mgr.idle()
    expect(mgr.get(job.id)!.state).toBe('done')
    expect(count('SELECT count(*) AS c FROM messages')).toBe(12)

    // A job left "running" by a crash becomes interrupted at startup; resuming skips what was applied.
    svc.db.prepare("UPDATE sources SET state = 'running' WHERE id = ?").run(job.id)
    new ImportManager(svc).recover()
    expect(mgr.get(job.id)!.state).toBe('interrupted')
    const r = await mgr.resume(job.id)
    await mgr.idle()
    const done = mgr.get(r.id)!
    expect(done.state).toBe('done')
    expect(done.progress!.counts.messagesNew).toBe(9) // carried over from the earlier run, nothing re-applied
  })

  it('reports progress on the event bus', async () => {
    const { svc, run } = setup()
    const seen: string[] = []
    svc.bus.subscribe((e) => {
      if (e.type === 'import') seen.push(`${e.job.state}:${e.job.progress?.phase}`)
    })
    await run({ path: 'tg-json-full' })
    expect(seen[0]).toMatch(/^running:/)
    expect(seen.at(-1)).toBe('done:Finished')
    expect(seen.some((s) => s.includes('Chat: Test Group'))).toBe(true)
  })
})

describe('import API', () => {
  it('lists candidates, starts a job, reports it, rejects bad requests', async () => {
    const { svc, mgr } = setup()
    const { buildServer } = await import('../src/api/server.ts')
    const { AccountManager } = await import('../src/telegram/manager.ts')
    const app = await buildServer({ svc, accounts: new AccountManager(svc), imports: mgr })
    const setupRes = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'long enough pw' } })
    const cookie = String(setupRes.headers['set-cookie']).split(';')[0]!
    const get = (url: string) => app.inject({ url, headers: { cookie } })
    const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, headers: { cookie }, payload: payload as object })

    expect((await app.inject('/api/imports')).statusCode).toBe(401)
    const cands = (await get('/api/imports/candidates')).json() as { path: string }[]
    expect(cands.map((c) => c.path)).toContain('tg-json-single')
    expect((await post('/api/imports', { accountId: 1, path: '../outside' })).statusCode).toBe(400)
    expect((await post('/api/imports', { accountId: 1, uri: 'http://nope' })).statusCode).toBe(400)
    const started = await post('/api/imports', { accountId: 1, path: 'tg-json-single' })
    expect(started.statusCode).toBe(200)
    const job = started.json() as { id: number; state: string }
    expect(job.state).toBe('running')
    expect((await post('/api/imports', { accountId: 1, path: 'tg-json-full' })).statusCode).toBe(409)
    await mgr.idle()
    const done = (await get(`/api/imports/${job.id}`)).json() as { state: string; progress: { counts: { messagesNew: number } } }
    expect(done.state).toBe('done')
    expect(done.progress.counts.messagesNew).toBe(3)
    const list = (await get('/api/imports')).json() as { jobs: { id: number }[] }
    expect(list.jobs.map((j) => j.id)).toEqual([job.id])
    expect((await get('/api/imports/99999')).statusCode).toBe(404)
    await app.close()
  })
})
