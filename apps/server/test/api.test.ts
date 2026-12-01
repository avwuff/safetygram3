import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Queries } from '../src/api/queries.ts'
import { buildServer } from '../src/api/server.ts'
import { AccountManager } from '../src/telegram/manager.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { tempDir, testServices } from './helpers.ts'

const CHAT = 1001
function seeded() {
  const svc = testServices()
  const live = svc.merge.liveSource(1)
  svc.merge.observeUser(1, live, { userId: CHAT, userType: 'regular', firstName: 'Zoë', lastName: 'Müller' })
  svc.merge.observeChat(1, live, { chatId: CHAT, kind: 'private', peerUserId: CHAT })
  for (let i = 1; i <= 25; i++) {
    svc.merge.upsertMessage(1, live, {
      chatId: CHAT,
      messageId: serverToTdMessageId(i),
      date: 1_700_000_000 + i * 60,
      senderUserId: i % 2 ? CHAT : null,
      isOutgoing: i % 2 === 0,
      kind: 'text',
      text: i === 7 ? 'the café is at https://example.com/menu' : `line number ${i}`,
      media: [],
    })
  }
  svc.merge.markDeleted(1, CHAT, [serverToTdMessageId(7)], 'live_event')
  return svc
}

describe('Queries', () => {
  const svc = seeded()
  const q = new Queries(svc.db, svc.dir, svc.settings)

  it('pages a timeline backwards with stable cursors and no gaps', () => {
    const seen: number[] = []
    let page = q.messagePage(1, CHAT, { limit: 10 })
    expect(page.newer).toBeNull()
    for (;;) {
      seen.unshift(...page.messages.map((m) => m.messageId! / 2 ** 20))
      if (!page.older) break
      page = q.messagePage(1, CHAT, { before: page.older, limit: 10 })
    }
    expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
  })

  it('jumps to a date and pages forward', () => {
    const page = q.messagePage(1, CHAT, { around: 1_700_000_000 + 12 * 60, limit: 6 })
    expect(page.messages.map((m) => m.messageId! / 2 ** 20)).toEqual([10, 11, 12, 13, 14, 15])
    const next = q.messagePage(1, CHAT, { after: page.newer!, limit: 6 })
    expect(next.messages[0]!.messageId! / 2 ** 20).toBe(16)
  })

  it("shows only one person's messages, paging with the filter kept", () => {
    const ids = (p: { messages: { messageId: number | null }[] }) => p.messages.map((m) => m.messageId! / 2 ** 20)
    const page = q.messagePage(1, CHAT, { sender: CHAT, limit: 5 })
    expect(ids(page)).toEqual([17, 19, 21, 23, 25])
    expect(ids(q.messagePage(1, CHAT, { sender: CHAT, before: page.older!, limit: 5 }))).toEqual([7, 9, 11, 13, 15])
    const first = q.messagePage(1, CHAT, { sender: CHAT, start: true, limit: 3 })
    expect(ids(first)).toEqual([1, 3, 5])
    expect(ids(q.messagePage(1, CHAT, { sender: CHAT, after: first.newer!, limit: 3 }))).toEqual([7, 9, 11])
    expect(ids(q.messagePage(1, CHAT, { sender: CHAT, around: 1_700_000_000 + 12 * 60, limit: 4 }))).toEqual([9, 11, 13, 15])
  })

  it('describes a group: titles over time, who renamed it, members and activity', () => {
    const t = testServices()
    const live = t.merge.liveSource(1)
    const G = -100777
    t.merge.observeUser(1, live, { userId: 41, userType: 'regular', firstName: 'Ann' })
    t.merge.observeUser(1, live, { userId: 42, userType: 'regular', firstName: 'Ben' })
    t.merge.observeChat(1, live, { chatId: G, kind: 'supergroup', title: 'Hikers' }, 1_600_000_000_000)
    t.merge.observeChat(1, live, { chatId: G, kind: 'supergroup', title: 'Hikers' }, 1_600_000_500_000)
    t.merge.observeChat(1, live, { chatId: G, kind: 'supergroup', title: 'Trail crew' }, 1_700_000_000_000)
    const say = (n: number, from: number, date: number, over: Record<string, unknown> = {}) =>
      t.merge.upsertMessage(1, live, { chatId: G, messageId: serverToTdMessageId(n), date, senderUserId: from, isOutgoing: false, kind: 'text', text: `m${n}`, media: [], ...over })
    say(1, 41, 1_600_000_000)
    say(2, 42, 1_650_000_000)
    say(3, 41, 1_700_000_000)
    say(4, 42, 1_700_000_100, { kind: 'service', text: 'changed the title to "Trail crew"', extra: { type: 'messageChatChangeTitle' } })
    t.merge.markDeleted(1, G, [serverToTdMessageId(2)], 'live_event')
    const info = new Queries(t.db, t.dir, t.settings).chatInfo(1, G)!
    expect(info.titles.map((x) => x.title)).toEqual(['Hikers', 'Trail crew'])
    expect(info.renames).toMatchObject([{ title: 'Trail crew', by: { userId: 42 } }])
    expect(info.stats).toMatchObject({ messages: 4, deleted: 1, senders: 2 })
    expect(info.firstMessageAt).toBe(1_600_000_000)
    expect(info.members.map((m) => [m.person.userId, m.messages, m.deleted])).toEqual([
      [41, 2, 0],
      [42, 2, 1],
    ])
    expect(info.years.map((y) => y.year)).toEqual([2020, 2022, 2023])
  })

  it('starts at the first message and pages forward', () => {
    const page = q.messagePage(1, CHAT, { start: true, limit: 6 })
    expect(page.messages.map((m) => m.messageId! / 2 ** 20)).toEqual([1, 2, 3, 4, 5, 6])
    expect(page.older).toBeNull()
    expect(q.messagePage(1, CHAT, { after: page.newer!, limit: 6 }).messages[0]!.messageId! / 2 ** 20).toBe(7)
  })

  it('full-text search: substrings, diacritics-insensitive, URLs, deleted filter', () => {
    expect(q.search({ q: 'cafe' }).hits.map((h) => h.message.messageId! / 2 ** 20)).toEqual([7])
    expect(q.search({ q: 'example.com/men' }).hits).toHaveLength(1)
    expect(q.search({ q: 'number', deletedOnly: true }).hits).toHaveLength(0)
    expect(q.search({ q: 'café', deletedOnly: true }).hits[0]!.message.deletedHow).toBe('live_event')
    const hit = q.search({ q: 'café' }).hits[0]!
    expect(hit.snippet).toContain('caf')
    expect(hit.chatTitle).toBe('Zoë Müller')
  })

  it('short terms fall back to LIKE; results paginate', () => {
    const p1 = q.search({ q: 'line 1', limit: 5 })
    expect(p1.hits).toHaveLength(5)
    const p2 = q.search({ q: 'line 1', limit: 5, cursor: p1.next! })
    const all = [...p1.hits, ...p2.hits].map((h) => h.message.messageId! / 2 ** 20)
    expect(new Set(all).size).toBe(all.length)
    expect(all.every((n) => String(n).includes('1'))).toBe(true)
  })

  it('chat and people search match any name a person has had', () => {
    const s = testServices()
    const live = s.merge.liveSource(1)
    const qs = new Queries(s.db, s.dir, s.settings)
    s.merge.observeUser(1, live, { userId: 77, userType: 'regular', firstName: 'Rusty', lastName: 'Fox', username: 'rustyfox' })
    s.merge.observeChat(1, live, { chatId: 77, kind: 'private', peerUserId: 77 })
    s.merge.observeUser(1, live, { userId: 77, userType: 'regular', firstName: 'Ember', username: 'emberwolf' })
    s.merge.observeUser(1, live, { userId: 78, userType: 'regular', firstName: 'Someone', lastName: 'Else' })
    s.merge.observeChat(1, live, { chatId: 78, kind: 'private', peerUserId: 78 })
    for (const term of ['ember', 'rusty fox', 'rustyfox']) {
      expect(qs.chats({ q: term }).map((c) => c.chatId), term).toEqual([77])
      expect(qs.users({ q: term }).map((u) => u.userId), term).toEqual([77])
    }
    expect(qs.chats({ q: 'nobody' })).toEqual([])
    expect(qs.users({ q: 'nobody' })).toEqual([])
    // Only chats wiped on Telegram.
    s.db.prepare('UPDATE chats SET wiped_at = 1 WHERE chat_id = 78').run()
    expect(qs.chats({ wipedOnly: true }).map((c) => c.chatId)).toEqual([78])
  })

  it('people sort by messages, name and how many records were merged in', () => {
    const svc = testServices()
    const live = svc.merge.liveSource(1)
    const add = (userId: number, firstName: string, messages: number) => {
      svc.merge.observeUser(1, live, { userId, userType: 'regular', firstName })
      svc.merge.observeChat(1, live, { chatId: userId, kind: 'private', peerUserId: userId })
      for (let i = 0; i < messages; i++) {
        svc.merge.upsertMessage(1, live, {
          chatId: userId,
          messageId: serverToTdMessageId(userId * 100 + i),
          date: 1_700_000_000 + i,
          senderUserId: userId,
          isOutgoing: false,
          kind: 'text',
          text: `m ${i}`,
          media: [],
        })
      }
    }
    add(11, 'Carol', 3)
    add(12, 'alice', 1)
    add(13, 'Bob', 2)
    const at = Date.now()
    svc.db.prepare('INSERT INTO user_aliases (from_user_id, to_user_id, merged_at) VALUES (90, 13, ?), (91, 13, ?), (92, 12, ?)').run(at, at, at)
    const qq = new Queries(svc.db, svc.dir, svc.settings)
    const ids = (sort: Parameters<typeof qq.users>[0]['sort']) => qq.users({ sort }).map((u) => u.userId)
    expect(ids('messages_desc')).toEqual([11, 13, 12])
    expect(ids('messages_asc')).toEqual([12, 13, 11])
    expect(ids('name')).toEqual([12, 13, 11])
    expect(ids('merged')).toEqual([13, 12, 11])
    expect(qq.users({ sort: 'merged' }).map((u) => u.mergedCount)).toEqual([2, 1, 0])
    // Private chats only: counts are the whole one-to-one chat, including my side.
    svc.merge.observeUser(1, live, { userId: 14, userType: 'regular', firstName: 'Dana' })
    svc.merge.observeChat(1, live, { chatId: -500, kind: 'supergroup', title: 'Group' })
    for (const [i, from] of [14, 14, 14, 14, 14, 11].entries())
      svc.merge.upsertMessage(1, live, { chatId: -500, messageId: serverToTdMessageId(9000 + i), date: 1_700_000_100 + i, senderUserId: from, isOutgoing: false, kind: 'text', text: 'g', media: [] })
    svc.merge.upsertMessage(1, live, { chatId: 12, messageId: serverToTdMessageId(9100), date: 1_700_000_200, senderUserId: null, isOutgoing: true, kind: 'text', text: 'mine', media: [] })
    expect(ids('messages_desc')).toEqual([14, 11, 13, 12])
    const priv = qq.users({ privateOnly: true, sort: 'messages_desc' })
    expect(priv.map((u) => [u.userId, u.messageCount])).toEqual([[11, 3], [12, 2], [13, 2]])
  })

  it('deleted feed and user detail', () => {
    expect(q.deleted({}).items.map((i) => i.message.messageId! / 2 ** 20)).toEqual([7])
    const u = q.user(CHAT)!
    expect(u.identity.displayName).toBe('Zoë Müller')
    expect(u.chats).toEqual([expect.objectContaining({ chatId: CHAT, messageCount: 25 })])
  })
})

/** As the browser sees it (line breaks are LF once parsed); the file has CRLF, as built on Windows. */
const INLINE_SCRIPT = "\n  document.documentElement.dataset.theme = 'memphis'\n"
const INLINE_SCRIPT_CRLF = INLINE_SCRIPT.replaceAll('\n', '\r\n')

describe('HTTP API: limits across addresses and configured hosts', () => {
  it('caps wrong passwords from all addresses together', async () => {
    const svc = testServices()
    const app = await buildServer({ svc, accounts: new AccountManager(svc) })
    await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'long enough pw' } })
    const login = (ip: string, password = 'wrong') => app.inject({ method: 'POST', url: '/api/login', payload: { password }, remoteAddress: ip })
    for (let i = 0; i < 30; i++) expect((await login(`10.1.0.${i}`)).statusCode).toBe(401)
    const next = await login('10.2.0.1', 'long enough pw')
    expect(next.statusCode).toBe(429)
    expect(Number(next.headers['retry-after'])).toBeGreaterThan(0)
    await app.close()
  })

  it('answers to SAFETYGRAM_ALLOWED_HOSTS and the public URL', async () => {
    const svc = testServices()
    svc.cfg.allowedHosts = ['archive.lan']
    const g = svc.settings.getGlobal()
    svc.settings.setGlobal({ ...g, alerts: { ...g.alerts, publicUrl: 'https://Safetygram.Example.com/' } })
    const app = await buildServer({ svc, accounts: new AccountManager(svc) })
    for (const [host, code] of [
      ['archive.lan:40490', 200],
      ['safetygram.example.com', 200],
      ['other.example.com', 421],
    ] as const)
      expect((await app.inject({ url: '/api/session', headers: { host } })).statusCode, host).toBe(code)
    await app.close()
  })

  it('trusts X-Forwarded-For only from a configured proxy', async () => {
    const svc = testServices()
    svc.cfg.trustProxy = '10.9.0.1'
    const app = await buildServer({ svc, accounts: new AccountManager(svc) })
    await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'long enough pw' } })
    const login = (remoteAddress: string, xff: string) =>
      app.inject({ method: 'POST', url: '/api/login', payload: { password: 'wrong' }, remoteAddress, headers: { 'x-forwarded-for': xff } })
    // Through the proxy, each client has its own throttle.
    expect((await login('10.9.0.1', '1.1.1.1')).statusCode).toBe(401)
    expect((await login('10.9.0.1', '2.2.2.2')).statusCode).toBe(401)
    expect((await login('10.9.0.1', '1.1.1.1')).statusCode).toBe(429)
    // Anyone else's header is ignored.
    expect((await login('10.9.0.7', '3.3.3.3')).statusCode).toBe(401)
    expect((await login('10.9.0.7', '4.4.4.4')).statusCode).toBe(429)
    await app.close()
  })
})

describe('HTTP API', () => {
  let app: FastifyInstance
  let cookie = ''
  const svc = seeded()

  beforeAll(async () => {
    svc.cfg.webDir = tempDir('sg-web-')
    fs.writeFileSync(path.join(svc.cfg.webDir, 'index.html'), `<!doctype html><title>Safetygram</title><script>${INLINE_SCRIPT_CRLF}</script><script type="module" src="/assets/x.js"></script>`)
    app = await buildServer({ svc, accounts: new AccountManager(svc) })
  })
  afterAll(async () => {
    await app.close()
  })

  it('percent-encoded paths are the same routes and need the same session', async () => {
    for (const url of ['/%61pi/settings', '/%61pi/accounts', '/%61pi/sessions', '/api/%73ettings', '/%6dedia/1', '/%61pi/stream'])
      expect((await app.inject(url)).statusCode, url).toBe(401)
    expect((await app.inject({ method: 'PUT', url: '/%61pi/settings', payload: {} })).statusCode).toBe(401)
  })

  it('healthz says only whether the server works', async () => {
    const r = await app.inject('/healthz')
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ ok: true })
  })

  it('refuses host names it was not told about (DNS rebinding)', async () => {
    expect((await app.inject({ url: '/api/session', headers: { host: 'evil.example' } })).statusCode).toBe(421)
    expect((await app.inject({ url: '/', headers: { host: 'rebind.attacker.test:40490' } })).statusCode).toBe(421)
    for (const host of ['localhost:40490', '127.0.0.1:40490', '[::1]:40490', '192.168.1.20', 'app.localhost'])
      expect((await app.inject({ url: '/api/session', headers: { host } })).statusCode, host).toBe(200)
    // The container healthcheck may use any name.
    expect((await app.inject({ url: '/healthz', headers: { host: 'safetygram' } })).statusCode).toBe(200)
  })

  it('sends a CSP that allows only its own scripts and the inline one, by hash', async () => {
    const csp = String((await app.inject('/chats')).headers['content-security-policy'])
    const hash = crypto.createHash('sha256').update(INLINE_SCRIPT).digest('base64')
    expect(csp).toContain(`script-src 'self' 'sha256-${hash}'`)
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain('unsafe-eval')
  })

  it('requires setup, then a session, for every API and media route', async () => {
    expect((await app.inject('/api/session')).json()).toEqual({ authenticated: false, setupRequired: true })
    expect((await app.inject('/api/chats')).statusCode).toBe(401)
    expect((await app.inject('/media/1')).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'short' } })).statusCode).toBe(400)
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'long enough pw' } })
    expect(res.statusCode).toBe(200)
    cookie = String(res.headers['set-cookie']).split(';')[0]!
    expect(String(res.headers['set-cookie'])).toMatch(/HttpOnly/i)
    expect((await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'another one!' } })).statusCode).toBe(409)
  })

  it('serves chats, messages and search to a logged-in session', async () => {
    const chats = (await app.inject({ url: '/api/chats?logged=1', headers: { cookie } })).json()
    expect(chats).toEqual([expect.objectContaining({ chatId: CHAT, title: 'Zoë Müller', messageCount: 25, deletedCount: 1 })])
    const page = (await app.inject({ url: `/api/chats/1/${CHAT}/messages?limit=5`, headers: { cookie } })).json()
    expect(page.messages).toHaveLength(5)
    const search = (await app.inject({ url: '/api/search?q=cafe', headers: { cookie } })).json()
    expect(search.hits).toHaveLength(1)
  })

  it('throttles repeated wrong passwords', async () => {
    const bad = () => app.inject({ method: 'POST', url: '/api/login', payload: { password: 'wrong' }, remoteAddress: '10.0.0.9' })
    expect((await bad()).statusCode).toBe(401)
    expect((await bad()).statusCode).toBe(429)
  })

  it('X-Forwarded-For does not get around the throttle (no proxy is trusted by default)', async () => {
    const bad = (i: number) =>
      app.inject({ method: 'POST', url: '/api/login', payload: { password: 'wrong' }, remoteAddress: '10.0.0.10', headers: { 'x-forwarded-for': `1.2.3.${i}` } })
    expect((await bad(1)).statusCode).toBe(401)
    expect((await bad(2)).statusCode).toBe(429)
  })

  it('throttles wrong current passwords when changing the password', async () => {
    const change = () =>
      app.inject({ method: 'POST', url: '/api/password', payload: { current: 'wrong', next: 'whatever long' }, headers: { cookie }, remoteAddress: '10.0.0.11' })
    // 403: a 401 would make the web app think it was signed out.
    expect((await change()).statusCode).toBe(403)
    expect((await change()).statusCode).toBe(429)
  })

  it('refuses a malformed paging cursor with 400, not a crash', async () => {
    for (const url of [`/api/chats/1/${CHAT}/messages?after=nope`, `/api/chats/1/${CHAT}/messages?before=1:x`, '/api/search?q=line&cursor=x', '/api/deleted?cursor=1'])
      expect((await app.inject({ url, headers: { cookie } })).statusCode, url).toBe(400)
  })

  it('finds short words in text that was edited away', async () => {
    const live = svc.merge.liveSource(1)
    const r = svc.merge.upsertMessage(1, live, { chatId: CHAT, messageId: serverToTdMessageId(500), date: 1_700_100_000, isOutgoing: true, kind: 'text', text: 'ok zq', media: [] })
    svc.merge.applyEdit(1, live, { chatId: CHAT, messageId: serverToTdMessageId(500), date: 1_700_100_000, editDate: 1_700_100_100, isOutgoing: true, kind: 'text', text: 'all fine', media: [] })
    const hits = (await app.inject({ url: '/api/search?q=zq', headers: { cookie } })).json().hits as { message: { rowid: number } }[]
    expect(hits.map((h) => h.message.rowid)).toEqual([r.rowid])
  })

  it('serves media of other types as a download, never as itself', async () => {
    const store = new (await import('../src/media/store.ts')).MediaStore(svc.mediaRoot)
    const add = async (body: string, ext: string, mime: string, name: string) => {
      const src = path.join(tempDir(), `f.${ext}`)
      fs.writeFileSync(src, body)
      const { sha256 } = await store.putFile(src, ext)
      return Number(
        svc.db
          .prepare("INSERT INTO media (kind, sha256, size, ext, mime, file_name, state) VALUES ('document', ?, ?, ?, ?, ?, 'stored')")
          .run(sha256, body.length, ext, mime, name).lastInsertRowid,
      )
    }
    for (const [ext, mime] of [
      ['html', 'text/html'],
      ['svg', 'image/svg+xml'],
      ['xml', 'application/xhtml+xml'],
      ['html', 'TEXT/HTML; charset=utf-8'],
    ] as const) {
      const r = await app.inject({ url: `/media/${await add('<script>alert(1)</script>', ext, mime, `x.${ext}`)}`, headers: { cookie } })
      expect(r.statusCode).toBe(200)
      expect(r.headers['content-type'], mime).toBe('application/octet-stream')
      expect(String(r.headers['content-disposition'])).toMatch(/^attachment; filename\*=UTF-8''x\./)
      expect(String(r.headers['content-security-policy'])).toMatch(/^sandbox; default-src 'none'/)
    }
    const jpg = await app.inject({ url: `/media/${await add('\xff\xd8\xff', 'jpg', 'image/jpeg', 'p.jpg')}`, headers: { cookie } })
    expect(jpg.headers['content-type']).toBe('image/jpeg')
    expect(jpg.headers['content-disposition']).toMatch(/^inline/)
    expect(String(jpg.headers['content-security-policy'])).toMatch(/^sandbox/)
    const pdf = await app.inject({ url: `/media/${await add('%PDF-1.4', 'pdf', 'application/pdf', 'd.pdf')}`, headers: { cookie } })
    expect(pdf.headers['content-type']).toBe('application/pdf')
    expect(pdf.headers['content-security-policy']).toBeUndefined()
    const dl = await app.inject({ url: `/media/${await add('\xff\xd8\xff', 'jpg', 'image/jpeg', 'q.jpg')}?download`, headers: { cookie } })
    expect(dl.headers['content-type']).toBe('image/jpeg')
    expect(dl.headers['content-disposition']).toMatch(/^attachment/)
  })

  it('serves stored media with Range support', async () => {
    const src = path.join(tempDir(), 'clip.mp4')
    fs.writeFileSync(src, '0123456789')
    const stored = await new (await import('../src/media/store.ts')).MediaStore(svc.mediaRoot).putFile(src, 'mp4')
    const id = Number(
      svc.db.prepare("INSERT INTO media (kind, sha256, size, ext, mime, state) VALUES ('video', ?, 10, 'mp4', 'video/mp4', 'stored')").run(stored.sha256).lastInsertRowid,
    )
    const full = await app.inject({ url: `/media/${id}`, headers: { cookie } })
    expect(full.statusCode).toBe(200)
    expect(full.body).toBe('0123456789')
    const part = await app.inject({ url: `/media/${id}`, headers: { cookie, range: 'bytes=2-5' } })
    expect(part.statusCode).toBe(206)
    expect(part.body).toBe('2345')
    expect(part.headers['content-range']).toBe('bytes 2-5/10')
  })

  it('SPA fallback serves index.html for client routes, 404 JSON for unknown API', async () => {
    const r = await app.inject({ url: '/chats/1/1001', headers: { cookie } })
    expect(r.statusCode).toBe(200)
    expect(r.body).toContain('Safetygram')
    expect((await app.inject({ url: '/api/nope', headers: { cookie } })).statusCode).toBe(404)
  })

  it('settings round-trip with validation', async () => {
    const s = (await app.inject({ url: '/api/settings', headers: { cookie } })).json()
    s.policies.group.logMessages = true
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie }, payload: s })).statusCode).toBe(200)
    expect(svc.settings.getGlobal().policies.group.logMessages).toBe(true)
    s.policies.group.media.kinds = ['not-a-kind']
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie }, payload: s })).statusCode).toBe(400)
  })
})

describe('HTTP API: sessions and live streams', () => {
  const signIn = async (app: FastifyInstance) =>
    String((await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'long enough pw' } })).headers['set-cookie']).split(';')[0]!
  async function server() {
    const svc = testServices()
    const app = await buildServer({ svc, accounts: new AccountManager(svc) })
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'long enough pw' } })
    const cookie = String(res.headers['set-cookie']).split(';')[0]!
    const base = await app.listen({ host: '127.0.0.1', port: 0 })
    /** Open a live stream; `ended` settles when the server ends it. */
    const stream = async (c: string) => {
      const r = await fetch(`${base}/api/stream`, { headers: { cookie: c } })
      expect(r.status).toBe(200)
      const reader = r.body!.getReader()
      await reader.read() // the opening "retry:" line
      const ended = (async () => {
        for (;;) if ((await reader.read()).done) return 'ended'
      })().catch(() => 'ended')
      return { ended }
    }
    return { app, cookie, stream }
  }
  const within = <T>(p: Promise<T>, ms = 2000) => Promise.race([p, new Promise<'still open'>((r) => setTimeout(() => r('still open'), ms))])

  it('changing the password keeps this browser signed in with a new session and signs out the rest', async () => {
    const { app, cookie } = await server()
    const other = await signIn(app)
    const res = await app.inject({ method: 'POST', url: '/api/password', headers: { cookie }, payload: { current: 'long enough pw', next: 'a new password' } })
    expect(res.statusCode).toBe(200)
    const fresh = String(res.headers['set-cookie']).split(';')[0]!
    expect(fresh).not.toBe(cookie)
    expect((await app.inject({ url: '/api/settings', headers: { cookie: fresh } })).statusCode).toBe(200)
    expect((await app.inject({ url: '/api/settings', headers: { cookie } })).statusCode).toBe(401)
    expect((await app.inject({ url: '/api/settings', headers: { cookie: other } })).statusCode).toBe(401)
    await app.close()
  })

  it('logging out ends that session’s live streams, and only those', async () => {
    const { app, cookie, stream } = await server()
    const other = await signIn(app)
    const mine = await stream(cookie)
    const theirs = await stream(other)
    await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie } })
    expect(await within(mine.ended)).toBe('ended')
    expect(await within(theirs.ended, 300)).toBe('still open')
    await app.close()
  })

  it('changing the password ends every open live stream', async () => {
    const { app, cookie, stream } = await server()
    const other = await stream(await signIn(app))
    const mine = await stream(cookie)
    await app.inject({ method: 'POST', url: '/api/password', headers: { cookie }, payload: { current: 'long enough pw', next: 'a new password' } })
    expect(await within(mine.ended)).toBe('ended')
    expect(await within(other.ended)).toBe('ended')
    await app.close()
  })
})
