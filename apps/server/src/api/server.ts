import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import cookie from '@fastify/cookie'
import fastifyStatic from '@fastify/static'
import {
  AccountSettingsSchema,
  CHAT_KINDS,
  ChatPolicySchema,
  GlobalSettingsSchema,
  IMPORT_FORMATS,
  PEOPLE_SORTS,
  type ChatDeletePlanDTO,
  type ChatMergePlanDTO,
  type ChatSenderDTO,
  type GroupToPrivateDTO,
  type GroupToPrivateResultDTO,
  type LogsDTO,
  type MarkOwnerResultDTO,
  type MediaBrowseDTO,
  type MediaRepairDTO,
  type MediaRepairOneDTO,
  type OrphanMediaDeleteDTO,
  type OrphanMediaDTO,
  type SessionDTO,
  type StreamEvent,
} from '@safetygram/shared'
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { z, ZodError } from 'zod'
import { ImportConflictError, ImportManager } from '../import/manager.ts'
import { ChatDeleter } from '../ingest/chat-delete.ts'
import { ConsolidateError, Consolidator } from '../ingest/consolidate.ts'
import { PeopleTools } from '../ingest/people-tools.ts'
import { MediaLocator, NotLinkedError } from '../media/locate.ts'
import { deleteOrphanMedia, scanOrphanMedia } from '../media/orphans.ts'
import { MediaStore } from '../media/store.ts'
import { ImportFormatError } from '../import/types.ts'
import type { Services } from '../services.ts'
import { NotFoundError, type AccountManager } from '../telegram/manager.ts'
import { levelIncludes, logBuffer, normalizeLevel, type LogBuffer } from '../log.ts'
import { errMessage } from '../util.ts'
import { Auth, SESSION_COOKIE } from './auth.ts'
import { Queries } from './queries.ts'
import { StatsQueries } from './stats.ts'

const PUBLIC_API = new Set(['/api/session', '/api/login', '/api/setup'])

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const id = z.coerce.number().int()
const optInt = z.coerce.number().int().optional()
/** A paging cursor as the API hands them out ("date:rowid"). */
const cursor = z
  .string()
  .regex(/^-?\d+:\d+$/, 'not a valid cursor')
  .optional()
const flag = z
  .enum(['1', '0', 'true', 'false'])
  .optional()
  .transform((v) => v === '1' || v === 'true')

export interface ServerDeps {
  svc: Services
  accounts: AccountManager
  imports?: ImportManager
  /** Where the Logs page reads from (default: the process-wide buffer). */
  logs?: LogBuffer
}

export async function buildServer({ svc, accounts, imports = new ImportManager(svc), logs = logBuffer }: ServerDeps): Promise<FastifyInstance> {
  // Child logger at 'warn' suppresses per-request info logs.
  // Request logs only at debug/trace; otherwise just warnings and errors.
  const httpLevel = levelIncludes(svc.cfg.logLevel, 'debug') ? normalizeLevel(svc.cfg.logLevel) : 'warn'
  // trustProxy is off unless configured: otherwise anyone could pick their own
  // req.ip with X-Forwarded-For and dodge the login throttle.
  const tp = svc.cfg.trustProxy
  // A hop count: trust that many proxies nearest to us (as proxy-addr does for a number).
  const trustProxy = typeof tp === 'number' ? (_addr: string, hop: number) => hop < tp : tp
  const app = Fastify({ loggerInstance: svc.log.child({ mod: 'http' }, { level: httpLevel }) as FastifyBaseLogger, trustProxy })
  const auth = new Auth(svc.db, svc.settings)
  const q = new Queries(svc.db, svc.dir, svc.settings)
  const stats = new StatsQueries(svc.db, svc.dir)
  /** The viewer's offset from UTC in minutes, for charts by hour and day. */
  const tz = z.coerce.number().int().min(-840).max(840).default(0)
  const consolidate = new Consolidator(svc.db, svc.merge)
  const peopleTools = new PeopleTools(svc.db, consolidate)
  const mediaStore = new MediaStore(svc.cfg.mediaDir)
  const locator = new MediaLocator({ db: svc.db, store: mediaStore, media: svc.media, dir: svc.dir, importsDir: svc.cfg.importsDir })
  const chatDeleter = new ChatDeleter(svc.db, svc.merge, svc.settings, mediaStore)
  const authTimer = setInterval(() => auth.purgeExpired(), 3_600_000)
  authTimer.unref()
  app.addHook('onClose', async () => clearInterval(authTimer))

  await app.register(cookie)

  // Open live-update streams with the session they were opened with, so that
  // logging out or changing the password ends them (the session is checked
  // only when a stream opens). A browser still signed in reconnects by itself.
  const streams = new Set<{ token: string | undefined; end: () => void }>()
  const closeStreams = (match: (token: string | undefined) => boolean) => {
    for (const s of [...streams]) if (match(s.token)) s.end()
  }
  // Before the server stops taking connections (it waits for open ones, and a stream never finishes by itself).
  app.addHook('preClose', async () => closeStreams(() => true))

  const cookieOpts = (req: FastifyRequest) =>
    ({ path: '/', httpOnly: true, sameSite: 'strict', secure: req.protocol === 'https', maxAge: 30 * 86_400 }) as const

  // ---- Host check: refuse names we weren't told about (DNS rebinding: a web
  // page whose name now points at 127.0.0.1 would otherwise be "same origin").
  // IP addresses and localhost are always fine; a rebinding attack needs a name.
  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.url === '/healthz') return
    const name = hostName(req.headers.host)
    if (name !== null && isAllowedHost(name, svc.cfg.allowedHosts, svc.settings.getGlobal().alerts.publicUrl)) return
    req.log.warn({ host: req.headers.host }, 'request for an unknown host name refused')
    return reply
      .code(421)
      .send({ error: `Host name "${req.headers.host ?? ''}" is not allowed. Set it as the public URL in Settings → Alerts, or add it to SAFETYGRAM_ALLOWED_HOSTS.` })
  })

  // ---- security headers for the app (media responses replace the CSP with a stricter one)
  const appCsp = contentSecurityPolicy(svc.cfg.webDir)
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('content-security-policy', appCsp)
    reply.header('x-content-type-options', 'nosniff')
    reply.header('x-frame-options', 'DENY')
    reply.header('referrer-policy', 'same-origin')
  })

  // ---- auth gate: everything under /api and /media requires a session.
  // Decided on the route the router matched, never the raw URL: the router
  // decodes the path, so `/%61pi/settings` is the `/api/settings` route.
  app.addHook('onRequest', async (req, reply) => {
    const route = req.routeOptions.url
    if (route === undefined) return // no such route: a 404 follows
    const protectedRoute = (route.startsWith('/api/') && !PUBLIC_API.has(route)) || route.startsWith('/media/')
    if (!protectedRoute) return
    if (!auth.validate(req.cookies[SESSION_COOKIE])) return reply.code(401).send({ error: 'Not logged in' })
  })

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      const i = err.issues[0]
      return reply.code(400).send({ error: i ? `${i.path.join('.') || 'request'}: ${i.message}` : 'Invalid request', issues: err.issues })
    }
    if (err instanceof NotFoundError) return reply.code(404).send({ error: err.message })
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message })
    if (err instanceof ImportFormatError) return reply.code(400).send({ error: err.message })
    if (err instanceof ImportConflictError) return reply.code(409).send({ error: err.message })
    if (err instanceof ConsolidateError) return reply.code(400).send({ error: err.message })
    const e = err as { code?: unknown; statusCode?: number }
    if (typeof e.statusCode === 'number' && e.statusCode < 500) return reply.code(e.statusCode).send({ error: errMessage(err) })
    // tdlib errors have a numeric code and are usually user errors (bad code, etc.)
    if (typeof e.code === 'number') {
      req.log.warn({ url: req.url, tdlibCode: e.code, err: errMessage(err) }, 'Telegram rejected the request')
      return reply.code(400).send({ error: errMessage(err) })
    }
    req.log.error({ err }, 'request failed')
    return reply.code(500).send({ error: 'Internal error' })
  })

  // ---------------------------------------------------------------- health

  // Public (no session), so it says nothing beyond whether the server works.
  app.get('/healthz', async (_req, reply) => {
    try {
      svc.db.prepare('SELECT 1').get()
    } catch {
      return reply.code(503).send({ ok: false })
    }
    return { ok: true }
  })

  // ------------------------------------------------------------ session/auth

  app.get('/api/session', async (req): Promise<SessionDTO> => ({
    authenticated: auth.validate(req.cookies[SESSION_COOKIE]),
    setupRequired: auth.setupRequired,
  }))

  app.post('/api/setup', async (req, reply) => {
    if (!auth.setupRequired) throw new HttpError(409, 'Already set up')
    const body = z.object({ password: z.string().min(8) }).parse(req.body)
    await auth.setPassword(body.password)
    reply.setCookie(SESSION_COOKIE, auth.createSession(req.ip, req.headers['user-agent']), cookieOpts(req))
    return { ok: true }
  })

  app.post('/api/login', async (req, reply) => {
    const body = z.object({ password: z.string() }).parse(req.body)
    const wait = auth.retryAfter(req.ip)
    if (wait) return reply.code(429).header('retry-after', wait).send({ error: `Too many attempts. Try again in ${wait}s.` })
    if (!(await auth.checkPassword(body.password, req.ip))) {
      svc.events.record({ accountId: 0, kind: 'login_failed', detail: { ip: req.ip, userAgent: req.headers['user-agent'] } })
      return reply.code(401).send({ error: 'Wrong password' })
    }
    svc.events.record({ accountId: 0, kind: 'login', detail: { ip: req.ip, userAgent: req.headers['user-agent'] } })
    reply.setCookie(SESSION_COOKIE, auth.createSession(req.ip, req.headers['user-agent']), cookieOpts(req))
    return { ok: true }
  })

  app.post('/api/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE]
    auth.destroy(token)
    closeStreams((s) => s === token)
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    return { ok: true }
  })

  app.post('/api/password', async (req, reply) => {
    const body = z.object({ current: z.string(), next: z.string().min(8) }).parse(req.body)
    const wait = auth.retryAfter(req.ip)
    if (wait) return reply.code(429).header('retry-after', wait).send({ error: `Too many attempts. Try again in ${wait}s.` })
    // 403, not 401: 401 means "logged out" to the web app.
    if (!(await auth.checkPassword(body.current, req.ip))) throw new HttpError(403, 'Current password is wrong')
    await auth.setPassword(body.next) // signs out every session, this one too...
    closeStreams(() => true)
    // ...so this browser gets a new one and stays signed in.
    reply.setCookie(SESSION_COOKIE, auth.createSession(req.ip, req.headers['user-agent']), cookieOpts(req))
    return { ok: true }
  })

  app.get('/api/sessions', async () => auth.sessions())

  // ---------------------------------------------------------------- accounts

  app.get('/api/accounts', async () => accounts.list())

  app.post('/api/accounts', async (req) => {
    const body = z.object({ label: z.string().trim().min(1).max(60) }).parse(req.body)
    return accounts.create(body.label)
  })

  app.get('/api/accounts/:id', async (req) => accounts.dto(z.object({ id }).parse(req.params).id))

  app.patch('/api/accounts/:id', async (req) => {
    const p = z.object({ id }).parse(req.params)
    const body = z.object({ label: z.string().trim().min(1).max(60) }).parse(req.body)
    return accounts.rename(p.id, body.label)
  })

  app.post('/api/accounts/:id/:action', async (req) => {
    const p = z.object({ id, action: z.enum(['pause', 'resume', 'logout']) }).parse(req.params)
    if (p.action === 'pause') return accounts.pause(p.id)
    if (p.action === 'resume') return accounts.resume(p.id)
    return accounts.logout(p.id)
  })

  app.post('/api/accounts/:id/auth/:step', async (req) => {
    const p = z.object({ id, step: z.enum(['phone', 'code', 'password', 'qr', 'resend', 'email', 'email_code']) }).parse(req.params)
    const body = z.object({ value: z.string().trim().default('') }).parse(req.body ?? {})
    const rt = accounts.get(p.id)
    if (!rt.isRunning) await rt.start()
    switch (p.step) {
      case 'phone':
        await rt.submitPhone(body.value)
        break
      case 'code':
        await rt.submitCode(body.value)
        break
      case 'password':
        await rt.submitPassword(body.value)
        break
      case 'qr':
        await rt.requestQr()
        break
      case 'resend':
        await rt.resendCode()
        break
      case 'email':
        await rt.submitEmail(body.value)
        break
      case 'email_code':
        await rt.submitEmailCode(body.value)
        break
    }
    return accounts.dto(p.id)
  })

  app.get('/api/accounts/:id/settings', async (req) => svc.settings.getAccount(z.object({ id }).parse(req.params).id))
  app.put('/api/accounts/:id/settings', async (req) => {
    const p = z.object({ id }).parse(req.params)
    return svc.settings.setAccount(p.id, AccountSettingsSchema.parse(req.body))
  })

  // ------------------------------------------------------------------- chats

  app.get('/api/chats', async (req) => {
    const qs = z
      .object({
        account: optInt,
        kind: z.string().optional(),
        q: z.string().optional(),
        logged: flag,
        wiped: flag,
        limit: optInt,
        offset: optInt,
      })
      .parse(req.query)
    const kinds = qs.kind?.split(',').filter((k): k is (typeof CHAT_KINDS)[number] => (CHAT_KINDS as readonly string[]).includes(k))
    return q.chats({ accountId: qs.account, kinds, q: qs.q, loggedOnly: qs.logged, wipedOnly: qs.wiped, limit: qs.limit, offset: qs.offset })
  })

  app.get('/api/chats/:account/:chat', async (req) => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    const c = q.chat(p.account, p.chat)
    if (!c) throw new NotFoundError('chat not found')
    const backfill = accounts.get(p.account).backfills.get(p.chat) ?? null
    return { ...c, backfill, needsOwner: consolidate.needsOwner(p.account, c.chatId) }
  })

  app.get('/api/chats/:account/:chat/info', async (req) => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    const info = q.chatInfo(p.account, p.chat)
    if (!info) throw new NotFoundError('chat not found')
    return info
  })

  app.get('/api/chats/:account/:chat/messages', async (req) => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    const qs = z
      .object({ before: cursor, after: cursor, around: optInt, start: z.enum(['1', 'true']).optional(), sender: optInt, limit: optInt })
      .parse(req.query)
    return q.messagePage(p.account, p.chat, { ...qs, start: qs.start !== undefined })
  })

  /** Who sent messages in this chat (for telling which of them is you). */
  app.get('/api/chats/:account/:chat/senders', async (req): Promise<ChatSenderDTO[]> => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    return consolidate.chatSenders(p.account, p.chat).flatMap(({ userId, ...r }) => {
      const person = svc.dir.identity(userId)
      return person ? [{ person, ...r }] : []
    })
  })

  /** These senders in this chat are you (an import couldn't tell). */
  app.post('/api/chats/:account/:chat/owner', async (req): Promise<MarkOwnerResultDTO> => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    const b = z.object({ userIds: z.array(z.number().int()).min(1).max(50) }).parse(req.body)
    const r = consolidate.markOwner(p.account, p.chat, b.userIds)
    req.log.info({ account: p.account, chat: p.chat, users: b.userIds, ...r }, 'chat owner marked')
    return r
  })

  /** Set or clear the name shown for a group or channel. */
  app.patch('/api/chats/:account/:chat', async (req) => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    const b = z.object({ customTitle: z.string().max(128).nullable() }).parse(req.body)
    consolidate.renameChat(p.account, p.chat, b.customTitle)
    return q.chat(p.account, p.chat)
  })

  app.put('/api/chats/:account/:chat/policy', async (req) => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    svc.settings.setChatPolicy(p.account, p.chat, req.body ? ChatPolicySchema.parse(req.body) : null)
    return q.chat(p.account, p.chat)
  })

  app.post('/api/chats/:account/:chat/backfill', async (req) => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    return accounts.get(p.account).backfill(p.chat)
  })

  app.delete('/api/chats/:account/:chat/backfill', async (req) => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    accounts.get(p.account).cancelBackfill(p.chat)
    return { ok: true }
  })

  /** Which of two chats a merge would keep. */
  app.get('/api/chats/:account/:chat/merge', async (req): Promise<ChatMergePlanDTO> => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    const qs = z.object({ with: id, keep: optInt }).parse(req.query)
    return planDto(consolidate.planChatMerge(p.account, p.chat, qs.with, qs.keep))
  })

  /** Merge another chat of the same account into this one (or this one into it; see the plan). */
  app.post('/api/chats/:account/:chat/merge', async (req) => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    const b = z.object({ with: id, keep: z.number().int().optional() }).parse(req.body)
    const r = consolidate.mergeChats(p.account, p.chat, b.with, b.keep)
    req.log.info({ account: p.account, kept: r.keep.chatId, merged: r.drop.chatId, moved: r.moved, combined: r.combined }, 'chats merged')
    return { chat: q.chat(p.account, r.keep.chatId), moved: r.moved, combined: r.combined }
  })

  /** What permanently deleting this chat would remove. */
  app.get('/api/chats/:account/:chat/delete', async (req): Promise<ChatDeletePlanDTO> => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    const { chatId: _, ...plan } = chatDeleter.plan(p.account, p.chat)
    return plan
  })

  /**
   * Permanently delete a chat, its messages and the media nothing else uses.
   * Asks for the admin password again. 403, not 401, for a wrong one: 401
   * means "logged out" to the web app.
   */
  app.post('/api/chats/:account/:chat/delete', async (req, reply) => {
    const p = z.object({ account: id, chat: id }).parse(req.params)
    const b = z.object({ password: z.string() }).parse(req.body)
    const wait = auth.retryAfter(req.ip)
    if (wait) return reply.code(429).header('retry-after', wait).send({ error: `Too many attempts. Try again in ${wait}s.` })
    if (!(await auth.checkPassword(b.password, req.ip))) return reply.code(403).send({ error: 'Wrong password' })
    const chatId = chatDeleter.plan(p.account, p.chat).chatId // 400 if there is no such chat, before touching anything
    // Stop a history download first, so it doesn't bring messages back.
    const rt = accounts.get(p.account)
    rt.dropBackfill(chatId)
    if (chatId !== p.chat) rt.dropBackfill(p.chat)
    const r = await chatDeleter.delete(p.account, p.chat)
    req.log.warn({ account: p.account, chat: r.chatId, messages: r.messages, mediaRemoved: r.mediaRemoved, filesRemoved: r.filesRemoved }, 'chat permanently deleted')
    svc.bus.emit({ type: 'message', accountId: p.account, chatId: r.chatId })
    return r
  })

  const planDto = (plan: ReturnType<Consolidator['planChatMerge']>): ChatMergePlanDTO => ({
    keep: q.chat(plan.keep.accountId, plan.keep.chatId)!,
    drop: q.chat(plan.drop.accountId, plan.drop.chatId)!,
    reason: plan.reason,
    fixed: plan.fixed,
  })

  app.get('/api/messages/:rowid/history', async (req) => {
    const p = z.object({ rowid: id }).parse(req.params)
    return { versions: q.messageVersions(p.rowid), sources: q.messageSources(p.rowid) }
  })

  // ------------------------------------------------------------------ search

  app.get('/api/search', async (req) => {
    const qs = z
      .object({
        q: z.string().default(''),
        account: optInt,
        chat: optInt,
        sender: optInt,
        from: optInt,
        to: optInt,
        kind: z.string().optional(),
        deleted: flag,
        cursor,
        limit: optInt,
      })
      .parse(req.query)
    return q.search({
      q: qs.q,
      accountId: qs.account,
      chatId: qs.chat,
      senderId: qs.sender,
      from: qs.from,
      to: qs.to,
      kind: qs.kind,
      deletedOnly: qs.deleted,
      cursor: qs.cursor,
      limit: qs.limit,
    })
  })

  app.get('/api/deleted', async (req) => {
    const qs = z.object({ account: optInt, cursor, limit: optInt }).parse(req.query)
    return q.deleted({ accountId: qs.account, cursor: qs.cursor, limit: qs.limit })
  })

  // ------------------------------------------------------------------ people

  app.get('/api/users', async (req) => {
    const qs = z.object({ q: z.string().optional(), deleted: flag, private: flag, sort: z.enum(PEOPLE_SORTS).optional(), limit: optInt, offset: optInt }).parse(req.query)
    return q.users({ q: qs.q, deletedOnly: qs.deleted, privateOnly: qs.private, sort: qs.sort, limit: qs.limit, offset: qs.offset })
  })

  app.get('/api/users/:id', async (req) => {
    const u = q.user(z.object({ id }).parse(req.params).id)
    if (!u) throw new NotFoundError('user not found')
    return u
  })

  /** Charts for the private chats with a person. */
  app.get('/api/users/:id/private-stats', async (req) => {
    const p = z.object({ id }).parse(req.params)
    return stats.privateChats(p.id, z.object({ tz }).parse(req.query).tz)
  })

  /** Set or clear the name shown for a person. */
  app.patch('/api/users/:id', async (req) => {
    const p = z.object({ id }).parse(req.params)
    const b = z.object({ customName: z.string().max(128).nullable() }).parse(req.body)
    consolidate.renameUser(p.id, b.customName)
    return q.user(p.id)
  })

  /** Merge this person (a deleted account or import placeholder) into another one. */
  app.post('/api/users/:id/merge', async (req) => {
    const p = z.object({ id }).parse(req.params)
    const b = z.object({ into: z.number().int() }).parse(req.body)
    const r = consolidate.mergeUsers(p.id, b.into)
    req.log.info({ from: p.id, into: b.into, ...r }, 'people merged')
    return { user: q.user(b.into), ...r }
  })

  /** Remove what imports put on a person (see Consolidator.clearImported); `dryRun` only counts. */
  app.post('/api/users/:id/clear-imported', async (req) => {
    const p = z.object({ id }).parse(req.params)
    const b = z.object({ dryRun: z.boolean().optional() }).parse(req.body ?? {})
    const r = consolidate.clearImported(p.id, { dryRun: b.dryRun })
    if (!b.dryRun) req.log.info({ user: p.id, messages: r.messages, unmerged: r.unmerged }, 'cleared imported data of a person')
    return r
  })

  // ------------------------------------------------------------------ tools

  /** Deleted accounts showing no name, whose name history has one. */
  app.get('/api/tools/deleted-names', async () => peopleTools.nameRecoveries())

  app.post('/api/tools/deleted-names', async (req) => {
    const b = z.object({ userIds: z.array(z.number().int()).max(100_000) }).parse(req.body)
    return { restored: peopleTools.restoreNames(b.userIds) }
  })

  /** People records that may be one person split across several. */
  app.get('/api/tools/duplicates', async () => peopleTools.duplicates())

  /** Media whose file is on disk but not shown (e.g. after merging chats); `dryRun` only counts. */
  app.post('/api/tools/repair-media', async (req): Promise<MediaRepairDTO> => {
    const b = z.object({ dryRun: z.boolean().optional() }).parse(req.body ?? {})
    const r = svc.media.repair({ dryRun: b.dryRun })
    if (!b.dryRun) req.log.info(r, 'media repaired')
    return r
  })

  /** Media nothing uses: records nothing refers to, and files in the media folder no record points at. Changes nothing. */
  let orphanJob: Promise<unknown> | null = null
  const oneOrphanJob = async <T>(run: () => Promise<T>): Promise<T> => {
    if (orphanJob) throw new HttpError(409, 'The media folder is already being checked or cleaned')
    const p = run()
    orphanJob = p
    try {
      return await p
    } finally {
      orphanJob = null
    }
  }
  app.get('/api/tools/orphan-media', async (): Promise<OrphanMediaDTO> => oneOrphanJob(() => scanOrphanMedia(svc.db, mediaStore)))

  /** Delete what the check finds (each item is checked again first: anything in use by then is kept). */
  app.post('/api/tools/orphan-media/delete', async (req): Promise<OrphanMediaDeleteDTO> => {
    const r = await oneOrphanJob(() => deleteOrphanMedia(svc.db, mediaStore))
    req.log.info(r, 'deleted unused media')
    return r
  })

  /** Groups an import made up that look like private chats. Reads every such group. */
  app.get('/api/tools/groups-to-private', async (): Promise<GroupToPrivateDTO[]> => peopleTools.groupsToPrivate())

  /** Make one of them the private chat with that person. */
  app.post('/api/tools/groups-to-private', async (req): Promise<GroupToPrivateResultDTO> => {
    const b = z.object({ accountId: z.number().int(), chatId: z.number().int() }).parse(req.body)
    const r = consolidate.groupToPrivate(b.accountId, b.chatId)
    req.log.info({ account: b.accountId, chat: b.chatId, ...r }, 'made an imported group a private chat')
    return { accountId: b.accountId, ...r }
  })

  /** "Keep as group": stop suggesting this chat. */
  app.post('/api/tools/groups-to-private/keep', async (req) => {
    const b = z.object({ accountId: z.number().int(), chatId: z.number().int() }).parse(req.body)
    consolidate.keepGroup(b.accountId, b.chatId)
    return { ok: true }
  })

  /** "Not the same person": stop suggesting this pair. */
  app.post('/api/tools/duplicates/dismiss', async (req) => {
    const b = z.object({ a: z.number().int(), b: z.number().int() }).parse(req.body)
    peopleTools.dismiss(b.a, b.b)
    return { ok: true }
  })

  // ------------------------------------------------------------------ events

  app.get('/api/events', async (req) => {
    const qs = z
      .object({ before: optInt, kind: z.string().optional(), account: optInt, user: optInt, chat: optInt, limit: optInt })
      .parse(req.query)
    return svc.events.list({ before: qs.before, kind: qs.kind, accountId: qs.account, userId: qs.user, chatId: qs.chat, limit: qs.limit })
  })

  app.post('/api/events/:id/dismiss', async (req) => {
    svc.events.dismiss(z.object({ id }).parse(req.params).id)
    return { ok: true }
  })

  // ---------------------------------------------------------------- settings

  app.get('/api/settings', async () => svc.settings.getGlobal())
  app.put('/api/settings', async (req) => svc.settings.setGlobal(GlobalSettingsSchema.parse(req.body)))

  /** All chats with a per-chat override, across accounts. */
  app.get('/api/chat-policies', async () =>
    accounts
      .list()
      .flatMap((a) => svc.settings.listChatPolicies(a.id).map((p) => q.chat(a.id, p.chatId)))
      .filter((c) => c !== null),
  )

  app.post('/api/alerts/test', async (req) => {
    const body = z.object({ account: optInt }).parse(req.body ?? {})
    return svc.events.test(body.account ?? 0)
  })

  app.post('/api/alerts/telegram/discover', async (req) => {
    const body = z.object({ token: z.string().min(10) }).parse(req.body)
    return svc.events.discoverBotChats(body.token)
  })

  app.get('/api/stats', async () => q.stats())

  app.get('/api/stats/overview', async (req) => {
    const p = z.object({ account: optInt, tz }).parse(req.query)
    return stats.overview(p.account ?? null, p.tz)
  })

  // ------------------------------------------------------------------- media

  /** Look for an attachment's file wherever the archive may still have it (see MediaLocator). */
  /** Saved photos, videos and GIFs from every chat, newest first (the Media page). */
  app.get('/api/media', async (req): Promise<MediaBrowseDTO> => {
    const qs = z
      .object({
        account: optInt,
        chat: optInt,
        types: z
          .string()
          .default('photo,video,gif')
          .transform((v) => v.split(',').filter(Boolean))
          .pipe(z.array(z.enum(['photo', 'video', 'gif']))),
        private: flag,
        mine: z.enum(['0', '1']).default('1'),
        before: cursor,
        after: cursor,
        limit: optInt,
      })
      .parse(req.query)
    return q.mediaBrowse({
      accountId: qs.account,
      chatId: qs.account ? qs.chat : undefined,
      types: qs.types,
      privateOnly: qs.private,
      withOutgoing: qs.mine === '1',
      before: qs.before,
      after: qs.after,
      limit: qs.limit,
    })
  })

  app.post('/api/media/:id/repair', async (req): Promise<MediaRepairOneDTO> => {
    const p = z.object({ id }).parse(req.params)
    const b = z.object({ rowid: z.number().int() }).parse(req.body)
    try {
      const r = await locator.repair(p.id, b.rowid)
      req.log.info({ media: p.id, rowid: b.rowid, fixed: r.fixed, summary: r.summary }, 'media repair')
      return r
    } catch (e) {
      if (e instanceof NotLinkedError) throw new NotFoundError(e.message)
      throw e
    }
  })

  app.post('/api/media/:id/fetch', async (req) => ({ queued: svc.media.fetchNow(z.object({ id }).parse(req.params).id) }))

  app.get('/media/:id', async (req, reply) => {
    const f = svc.media.filePath(z.object({ id }).parse(req.params).id)
    if (!f) throw new NotFoundError('media not stored')
    // ?download: save it rather than show it.
    const download = (req.query as Record<string, unknown>).download !== undefined
    return sendFileWithRange(req, reply, f.path, f.mime, f.fileName, download)
  })

  // ----------------------------------------------------------------- imports

  app.get('/api/imports', async () => ({ jobs: imports.list(), importsDir: svc.cfg.importsDir }))
  app.get('/api/imports/candidates', async () => imports.candidates())
  app.get('/api/imports/:id', async (req) => {
    const job = imports.get(z.object({ id }).parse(req.params).id)
    if (!job) throw new NotFoundError('import not found')
    return job
  })
  app.post('/api/imports', async (req) => {
    const body = z
      .object({
        accountId: z.number().int(),
        path: z.string().min(1).optional(),
        uri: z.string().min(1).optional(),
        database: z.string().min(1).optional(),
        format: z.enum(IMPORT_FORMATS).optional(),
        restart: z.boolean().optional(),
      })
      .parse(req.body)
    return imports.start(body)
  })
  app.post('/api/imports/:id/cancel', async (req) => ({ cancelled: imports.cancel(z.object({ id }).parse(req.params).id) }))
  app.post('/api/imports/:id/resume', async (req) => {
    const { restart } = z.object({ restart: z.boolean().optional() }).parse(req.body ?? {})
    return imports.resume(z.object({ id }).parse(req.params).id, restart)
  })

  // -------------------------------------------------------------------- logs

  app.get('/api/logs', async (req): Promise<LogsDTO> => {
    const p = z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(logs.capacity).default(logs.capacity) }).parse(req.query)
    return { ...logs.since(p.after, p.limit), capacity: logs.capacity, level: normalizeLevel(svc.cfg.logPanelLevel, 'debug') }
  })

  // -------------------------------------------------------------------- live

  app.get('/api/stream', (req, reply) => {
    const token = req.cookies[SESSION_COOKIE]
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    reply.raw.write('retry: 5000\n\n')
    const send = (e: StreamEvent) => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`)
    const unsubscribe = svc.bus.subscribe(send)
    const stream = { token, end: () => reply.raw.end() }
    streams.add(stream)
    const ping = setInterval(() => {
      // The session can also end by expiring: stop then too.
      if (!auth.validate(token)) return stream.end()
      reply.raw.write(': ping\n\n')
    }, 25_000)
    const cleanup = () => {
      clearInterval(ping)
      unsubscribe()
      streams.delete(stream)
    }
    req.raw.on('close', cleanup)
    reply.raw.on('close', cleanup)
    reply.hijack()
  })

  // --------------------------------------------------------------- web app

  if (fs.existsSync(path.join(svc.cfg.webDir, 'index.html'))) {
    await app.register(fastifyStatic, { root: svc.cfg.webDir, wildcard: false, index: false })
    app.get('/*', (req, reply) => {
      const rel = (req.params as { '*': string })['*']
      const file = path.join(svc.cfg.webDir, rel)
      if (rel && file.startsWith(svc.cfg.webDir) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        if (rel.startsWith('assets/')) reply.header('cache-control', 'public, max-age=31536000, immutable')
        return reply.sendFile(rel)
      }
      if (rel.startsWith('api/')) return reply.code(404).send({ error: 'Not found' })
      return reply.header('cache-control', 'no-cache').sendFile('index.html') // SPA fallback
    })
  } else {
    svc.log.warn({ webDir: svc.cfg.webDir }, 'web app not built; only the API is served')
  }

  return app
}

async function sendFileWithRange(req: FastifyRequest, reply: FastifyReply, file: string, mime: string | null, fileName: string | null, download = false) {
  const stat = await fs.promises.stat(file).catch(() => null)
  if (!stat) throw new NotFoundError('media file missing on disk')
  // The type comes from whoever sent the file, so only types a browser shows
  // without running anything are served as themselves and inline. Anything
  // else (HTML, SVG, XML, scripts...) is a plain download: opened on this
  // origin it could act with the viewer's session.
  const type = mediaType(mime)
  const inline = type !== null && !download
  reply.header('accept-ranges', 'bytes')
  reply.header('cache-control', 'private, max-age=31536000, immutable')
  reply.header('content-type', type ?? 'application/octet-stream')
  reply.header('x-content-type-options', 'nosniff')
  // Even an inline file can't run script or reach anything: sandboxed, no sources.
  // PDFs are left without it, since browsers' PDF viewers don't work under a sandbox
  // (and run a PDF's own scripts apart from the page's origin).
  if (type === 'application/pdf') reply.removeHeader('content-security-policy')
  else reply.header('content-security-policy', "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'")
  if (fileName || !inline) {
    reply.header('content-disposition', `${inline ? 'inline' : 'attachment'}${fileName ? `; filename*=UTF-8''${encodeURIComponent(fileName)}` : ''}`)
  }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : stat.size - Number(range[2])
    let end = range[1] && range[2] ? Number(range[2]) : stat.size - 1
    start = Math.max(0, start)
    end = Math.min(end, stat.size - 1)
    if (start > end) return reply.code(416).header('content-range', `bytes */${stat.size}`).send()
    reply.code(206).header('content-range', `bytes ${start}-${end}/${stat.size}`).header('content-length', end - start + 1)
    return reply.send(fs.createReadStream(file, { start, end }))
  }
  reply.header('content-length', stat.size)
  return reply.send(fs.createReadStream(file))
}

/** Types served as themselves (inline): ones a browser displays without running anything. */
const INLINE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/heic',
  'image/heif',
  'text/plain',
  'application/pdf',
])

/** The type to serve a stored file as, or null if it must be a download (see sendFileWithRange). */
export function mediaType(mime: string | null): string | null {
  const t = (mime ?? '').split(';')[0]!.trim().toLowerCase()
  if (INLINE_TYPES.has(t) || /^(audio|video)\/[a-z0-9.+-]+$/.test(t)) return t === 'text/plain' ? 'text/plain; charset=utf-8' : t
  return null
}

/** The host name of a Host header, lower-case, without port or brackets; null if malformed. */
export function hostName(host: string | undefined): string | null {
  if (!host) return null
  const m = /^(?:\[([0-9a-f:.]+)\]|([^:[\]]+))(?::\d+)?$/i.exec(host.trim())
  const name = (m?.[1] ?? m?.[2])?.toLowerCase().replace(/\.$/, '')
  return name || null
}

/** Names the server answers to: localhost, IP addresses, the configured public URL and SAFETYGRAM_ALLOWED_HOSTS. */
export function isAllowedHost(name: string, allowed: readonly string[], publicUrl: string): boolean {
  if (name === 'localhost' || name.endsWith('.localhost') || net.isIP(name)) return true
  if (allowed.includes(name)) return true
  if (!publicUrl) return false
  try {
    return hostName(new URL(publicUrl).host) === name
  } catch {
    return false
  }
}

/**
 * The app's Content-Security-Policy: only its own scripts, plus the inline
 * script(s) in the built index.html, allowed by hash.
 */
function contentSecurityPolicy(webDir: string): string {
  let hashes: string[] = []
  try {
    // Browsers hash the script as parsed, after turning CRLF/CR into LF (a
    // Windows checkout builds an index.html with CRLF).
    const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8').replace(/\r\n?/g, '\n')
    hashes = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .map((m) => m[1]!)
      .filter((s) => s.trim())
      .map((s) => `'sha256-${crypto.createHash('sha256').update(s).digest('base64')}'`)
  } catch {
    // web app not built: API only
  }
  return [
    "default-src 'self'",
    `script-src 'self' ${hashes.join(' ')}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
}
