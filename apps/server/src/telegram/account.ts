import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AuthStep, ChatKind, CodeDelivery } from '@safetygram/shared'
import type * as Td from 'tdlib-types'
import type { Client } from 'tdl'
import { WipeDetector } from '../detect/wipe.ts'
import { isSyntheticChat } from '../ingest/consolidate.ts'
import type { Logger } from '../log.ts'
import type { Services } from '../services.ts'
import { errMessage, now, sleep, unpackJson } from '../util.ts'
import { CALL_CONTENT_TYPES, normalizeChat, normalizeContent, normalizeMessage, normalizeUser, statusSeenAt } from './normalize.ts'
import { type FileLookup, FileMismatchError, StaleFileRefError } from '../media/service.ts'
import { createLanes, type Lanes, LaneStoppedError, stopLanes } from './ratelimit.ts'
import { createTdClient } from './tdl.ts'

export interface AccountRow {
  account_id: number
  tg_user_id: number | null
  label: string
  phone: string | null
  state: string
  tdlib_dir: string
  created_at: number
}

export interface BackfillStatus {
  chatId: number
  state: 'running' | 'done' | 'failed' | 'cancelled'
  fetched: number
  inserted: number
  oldestDate: number | null
  /** Messages marked deleted that the download brought down, so no longer marked. */
  restored: number
  /** Messages the finished download didn't bring down, now marked deleted. */
  missing: number
  error?: string
}

const PERSONAL = new Set<ChatKind>(['private', 'secret', 'bot'])

/** One logged-in (or logging-in) Telegram account. */
export class AccountRuntime {
  readonly id: number
  auth: AuthStep = { step: 'starting' }
  private client: Client | null = null
  private detector: WipeDetector | null = null
  private sourceId: number
  private log: Logger
  private timers: NodeJS.Timeout[] = []
  private abort = new AbortController()
  private lanes: Lanes | null = null
  private fileSession = ''
  private chatKinds = new Map<number, ChatKind>()
  private botUsers = new Set<number>()
  readonly backfills = new Map<number, BackfillStatus>()
  private onChange: () => void
  private readonly svc: Services

  constructor(svc: Services, row: AccountRow, onChange: () => void) {
    this.svc = svc
    this.id = row.account_id
    this.sourceId = svc.merge.liveSource(row.account_id)
    this.log = svc.log.child({ mod: 'telegram', account: row.account_id })
    this.onChange = onChange
  }

  get isRunning(): boolean {
    return this.client !== null
  }

  private setAuth(a: AuthStep): void {
    this.auth = a
    this.onChange()
  }

  private row(): AccountRow {
    return this.svc.db.prepare('SELECT * FROM accounts WHERE account_id = ?').get(this.id) as AccountRow
  }

  // ------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    if (this.client) return
    const { cfg } = this.svc
    if (!cfg.tgApiId || !cfg.tgApiHash) return this.setAuth({ step: 'error', message: 'TG_API_ID / TG_API_HASH are not configured' })
    if (!cfg.secret) return this.setAuth({ step: 'error', message: 'SAFETYGRAM_SECRET is not configured' })
    const dir = this.row().tdlib_dir
    fs.mkdirSync(dir, { recursive: true })
    this.abort = new AbortController()
    this.lanes = createLanes(this.log)
    // tdlib file ids are only meaningful within this tdlib instance.
    this.fileSession = crypto.randomUUID()
    this.svc.merge.setFileSession(this.id, this.fileSession)
    const key = crypto.createHmac('sha256', cfg.secret).update(`tdlib:${this.id}`).digest('base64')
    this.log.info({ tdlibDir: dir }, 'opening tdlib session')
    this.client = createTdClient({
      apiId: cfg.tgApiId,
      apiHash: cfg.tgApiHash,
      databaseDirectory: path.join(dir, 'db'),
      filesDirectory: path.join(dir, 'files'),
      databaseEncryptionKey: key,
      deviceModel: cfg.deviceModel,
      appVersion: cfg.appVersion,
    })
    this.client.on('error', (e) => this.log.error({ err: errMessage(e) }, 'tdlib error'))
    this.client.on('update', (u) => {
      try {
        this.onUpdate(u)
      } catch (e) {
        this.log.error({ err: errMessage(e), update: u._ }, 'update handler failed')
      }
    })
    const client = this.client
    this.client.on('close', () => {
      // Ignore a close of an earlier client (stop() already let it go).
      if (this.client !== client) return
      // Closed by tdlib itself (session ended from another device, tdlib gave
      // up): stop the background work too, or it keeps failing against a
      // session that is gone.
      this.log.warn('tdlib session closed')
      this.teardown()
      this.client = null
      if (this.auth.step !== 'error') this.setAuth({ step: 'closed' })
    })
    this.detector = new WipeDetector(this.id, this.svc.db, this.svc.merge, this.svc.events, this.svc.media, { historyIsEmpty: (c) => this.historyIsEmpty(c) }, this.log)
  }

  /** Stop everything that runs alongside the tdlib client. */
  private teardown(): void {
    this.abort.abort()
    if (this.lanes) stopLanes(this.lanes)
    this.lanes = null
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer)
    this.reconcileTimer = null
    this.unwatchSettings?.()
    this.unwatchSettings = null
    this.detector?.stop()
    this.svc.media.detach(this.id)
  }

  async stop(): Promise<void> {
    this.teardown()
    const c = this.client
    this.client = null
    if (c) await c.close().catch(() => {})
    this.setAuth({ step: 'closed' })
  }

  async logout(): Promise<void> {
    if (this.client) await this.invoke({ _: 'logOut' }).catch(() => {})
    await this.stop()
    this.svc.db.prepare("UPDATE accounts SET state = 'logged_out' WHERE account_id = ?").run(this.id)
  }

  private invoke<T extends Td.$Function>(q: T): Promise<Td.$FunctionResultByName[T['_']]> {
    if (!this.client) return Promise.reject(new LaneStoppedError())
    return this.client.invoke(q as never) as Promise<Td.$FunctionResultByName[T['_']]>
  }

  /** Background call, paced and flood-wait aware (see ratelimit.ts). */
  private bg<T extends Td.$Function>(lane: keyof Lanes, q: T, priority = 0): Promise<Td.$FunctionResultByName[T['_']]> {
    if (!this.lanes) return Promise.reject(new LaneStoppedError())
    return this.lanes[lane].run(() => this.invoke(q), { priority, label: q._ })
  }

  // ----------------------------------------------------------------- auth

  /** Run an auth call with logging; tdlib's error message is passed on to the UI. */
  private async authCall(what: string, q: Td.$Function, meta: Record<string, unknown> = {}): Promise<void> {
    this.log.info({ ...meta, step: this.auth.step }, `auth: ${what}`)
    try {
      await this.invoke(q as never)
      this.log.debug(`auth: ${what} accepted`)
    } catch (e) {
      const err = e as { code?: number; message?: string }
      this.log.warn({ code: err.code, err: errMessage(e) }, `auth: ${what} failed`)
      throw e
    }
  }

  async submitPhone(phone: string): Promise<void> {
    const cleaned = phone.replace(/[^\d+]/g, '')
    await this.authCall('submitting phone number', { _: 'setAuthenticationPhoneNumber', phone_number: cleaned }, { phone: maskPhone(cleaned) })
  }
  async requestQr(): Promise<void> {
    await this.authCall('requesting QR code login', { _: 'requestQrCodeAuthentication', other_user_ids: [] })
  }
  async resendCode(): Promise<void> {
    await this.authCall('requesting a new code', { _: 'resendAuthenticationCode' })
  }
  async submitCode(code: string): Promise<void> {
    await this.authCall('checking login code', { _: 'checkAuthenticationCode', code: code.replace(/\s/g, '') }, { length: code.length })
  }
  async submitPassword(password: string): Promise<void> {
    await this.authCall('checking 2FA password', { _: 'checkAuthenticationPassword', password })
  }
  async submitEmail(email: string): Promise<void> {
    await this.authCall('submitting login email', { _: 'setAuthenticationEmailAddress', email_address: email })
  }
  async submitEmailCode(code: string): Promise<void> {
    await this.authCall('checking email code', { _: 'checkAuthenticationEmailCode', code: { _: 'emailAddressAuthenticationCode', code } })
  }

  private onAuthState(s: Td.AuthorizationState): void {
    if (s._ === 'authorizationStateWaitCode') {
      const ci = s.code_info
      this.log.info(
        { state: s._, delivery: codeTypeName(ci.type), next: ci.next_type ? codeTypeName(ci.next_type) : null, resendInSec: ci.timeout },
        `auth: waiting for login code (${describeDelivery(ci.type)})`,
      )
    } else {
      this.log.info({ state: s._ }, 'auth: state changed')
    }
    switch (s._) {
      case 'authorizationStateWaitTdlibParameters':
        return this.setAuth({ step: 'starting' })
      case 'authorizationStateWaitPhoneNumber':
        return this.setAuth({ step: 'phone' })
      case 'authorizationStateWaitOtherDeviceConfirmation':
        return this.setAuth({ step: 'qr', link: s.link })
      case 'authorizationStateWaitCode':
        return this.setAuth({
          step: 'code',
          phone: s.code_info.phone_number,
          delivery: codeDelivery(s.code_info.type),
          next: s.code_info.next_type ? codeDelivery(s.code_info.next_type) : null,
          resendAt: Date.now() + s.code_info.timeout * 1000,
        })
      case 'authorizationStateWaitPassword':
        return this.setAuth({ step: 'password', hint: s.password_hint })
      case 'authorizationStateWaitEmailAddress':
        return this.setAuth({ step: 'email' })
      case 'authorizationStateWaitEmailCode':
        return this.setAuth({ step: 'email_code' })
      case 'authorizationStateWaitRegistration':
        return this.setAuth({ step: 'error', message: 'This phone number has no Telegram account. Sign up in an official app first.' })
      case 'authorizationStateWaitPremiumPurchase':
        this.log.warn({ state: s._ }, 'auth: Telegram requires a Premium purchase to log in with this number via SMS')
        return this.setAuth({
          step: 'error',
          message:
            'Telegram will only send an SMS code to this number after a Telegram Premium purchase. Sign in with a QR code instead (scan it from a phone where you are already logged in).',
        })
      case 'authorizationStateReady':
        this.setAuth({ step: 'ready' })
        void this.onReady().catch((e) => this.log.error({ err: errMessage(e) }, 'post-login setup failed'))
        return
      case 'authorizationStateLoggingOut':
      case 'authorizationStateClosing':
      case 'authorizationStateClosed':
        return this.setAuth({ step: 'closed' })
      default:
        this.log.warn({ state: (s as { _: string })._ }, 'auth: unsupported authorization state')
        return this.setAuth({ step: 'error', message: `Telegram asked for an unsupported login step (${(s as { _: string })._}). Try signing in with a QR code.` })
    }
  }

  private async onReady(): Promise<void> {
    const me = await this.invoke({ _: 'getMe' })
    this.log.info({ tgUserId: me.id }, 'signed in to Telegram; logging started')
    this.svc.db
      .prepare("UPDATE accounts SET tg_user_id = ?, phone = ?, state = 'active' WHERE account_id = ?")
      .run(me.id, me.phone_number || null, this.id)
    this.handleUser(me)
    this.onChange()
    this.svc.media.attach(this.id, {
      download: (ref, priority) => this.downloadVerified(ref, priority),
      deleteLocal: async (fileId) => {
        await this.invoke({ _: 'deleteFile', file_id: fileId })
      },
    })
    // Load the whole chat list so every chat (incl. groups/channels for the policy UI) is known.
    for (const list of [{ _: 'chatListMain' } as const, { _: 'chatListArchive' } as const]) {
      for (let i = 0; i < 50 && !this.abort.signal.aborted; i++) {
        try {
          await this.bg('history', { _: 'loadChats', chat_list: list, limit: 200 }, 10)
        } catch (e) {
          // 404 = everything loaded; anything else: stop and rely on live updates.
          if ((e as { code?: number }).code !== 404) this.log.warn({ list: list._, err: errMessage(e) }, 'loading chat list failed')
          break
        }
      }
    }
    this.log.info({ chats: this.chatKinds.size }, 'chat list loaded')
    this.upgradeRichMessages()
    this.upgradeCallMessages()
    this.scheduleBackgroundJobs()
  }

  private scheduleBackgroundJobs(): void {
    this.scheduleReconcile(2 * 60_000)
    // Interval changes in Settings take effect right away.
    this.unwatchSettings?.()
    this.unwatchSettings = this.svc.settings.onGlobalChange((next, before) => {
      if (next.detection.reconcileIntervalHours !== before.detection.reconcileIntervalHours && !this.reconciling) this.scheduleReconcile()
      if (next.detection.accountSweepIntervalHours !== before.detection.accountSweepIntervalHours) this.wakeRefresh?.abort()
    })
    void this.refreshLoop().catch((e) => {
      if (!this.abort.signal.aborted) this.log.warn({ err: errMessage(e) }, 'user refresh loop stopped')
    })
  }

  private reconcileTimer: NodeJS.Timeout | null = null
  private reconciling = false
  /** When the last offline-wipe check started (ms); the next is due an interval later. */
  private lastReconcileAt = 0
  private unwatchSettings: (() => void) | null = null
  /** Aborted to cut the refresh loop's current wait short (its interval changed). */
  private wakeRefresh: AbortController | null = null

  /** Plan the next offline-wipe check: after `delayMs`, else one interval (as set now) after the last one. */
  private scheduleReconcile(delayMs?: number): void {
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer)
    if (this.abort.signal.aborted) return
    const every = this.svc.settings.getGlobal().detection.reconcileIntervalHours * 3_600_000
    const delay = delayMs ?? Math.max(0, this.lastReconcileAt + every - Date.now())
    this.reconcileTimer = setTimeout(() => void this.runReconcile(), delay)
    this.reconcileTimer.unref()
  }

  private async runReconcile(): Promise<void> {
    this.reconcileTimer = null
    this.reconciling = true
    this.lastReconcileAt = Date.now()
    try {
      await this.detector?.reconcile(this.abort.signal)
    } catch (e) {
      this.log.warn({ err: errMessage(e) }, 'reconcile failed')
    } finally {
      this.reconciling = false
      this.scheduleReconcile()
    }
  }

  /**
   * Keeps info about the people we care about current (and notices deleted
   * accounts) with a slow, continuous trickle instead of bursts: each user is
   * re-checked about once per `accountSweepIntervalHours`, one request at a
   * time through the flood-aware users lane.
   */
  private async refreshLoop(): Promise<void> {
    const signal = this.abort.signal
    await sleep(5 * 60_000, signal) // let login-time sync settle first
    while (!signal.aborted) {
      const cycleMs = this.svc.settings.getGlobal().detection.accountSweepIntervalHours * 3_600_000
      const n = await this.svc.watcher.sweep(this.id, (uid) => this.refreshUser(uid), { staleBefore: now() - cycleMs, limit: 25, delayMs: 0, signal })
      if (n > 0) this.log.debug({ refreshed: n }, 'user refresh batch done')
      // Nothing stale: look again in 10 minutes, or as soon as the interval is changed.
      this.wakeRefresh = new AbortController()
      await sleep(n === 0 ? 10 * 60_000 : 1000, AbortSignal.any([signal, this.wakeRefresh.signal]))
      this.wakeRefresh = null
    }
  }

  // -------------------------------------------------------------- updates

  private onUpdate(u: Td.Update): void {
    if (this.log.isLevelEnabled('trace')) this.log.trace({ update: u._ }, 'tdlib update')
    switch (u._) {
      case 'updateAuthorizationState':
        return this.onAuthState(u.authorization_state)
      case 'updateUser':
        return this.handleUser(u.user)
      case 'updateUserFullInfo': {
        const obs = this.svc.merge.observeUser(this.id, this.sourceId, { userId: u.user_id, bio: u.user_full_info.bio?.text ?? null })
        this.svc.watcher.onObservation(this.id, obs, 'live_update')
        return
      }
      case 'updateUserStatus': {
        const at = statusSeenAt(u.status, now())
        if (at) this.svc.merge.touchUserActive(u.user_id, at)
        return
      }
      case 'updateNewChat':
        return this.handleChat(u.chat)
      case 'updateChatTitle':
        this.svc.merge.observeChat(this.id, this.sourceId, { chatId: u.chat_id, kind: this.kindOf(u.chat_id), title: u.title })
        return
      case 'updateChatPhoto': {
        const rec = { chatId: u.chat_id, kind: this.kindOf(u.chat_id), photo: u.photo ? { role: 'main' as const, kind: 'chat_photo', tgUniqueId: u.photo.big.remote.unique_id, tgFileId: u.photo.big.id } : null }
        this.svc.merge.observeChat(this.id, this.sourceId, rec)
        if (rec.photo) this.keepChatPhoto(u.chat_id, rec.kind)
        return
      }
      case 'updateNewMessage':
        if (u.message.sending_state) return // local, not yet on the server
        return this.ingest(u.message)
      case 'updateMessageSendSucceeded':
        return this.ingest(u.message)
      case 'updateMessageContent':
        return this.handleEdit(u.chat_id, u.message_id, u.new_content)
      case 'updateMessageEdited':
        this.svc.merge.noteEditDate(this.id, u.chat_id, u.message_id, u.edit_date)
        return
      case 'updateDeleteMessages': {
        // Only permanent deletions count; cache evictions are not deletions.
        if (!u.is_permanent || u.from_cache) return
        const rowids = this.svc.merge.markDeleted(this.id, u.chat_id, u.message_ids, 'live_event')
        this.log.debug({ chatId: u.chat_id, count: u.message_ids.length, known: rowids.length }, 'messages deleted')
        if (rowids.length) {
          this.svc.media.pinForMessages(rowids)
          this.detector?.onDeleted(u.chat_id, rowids)
        }
        return
      }
      case 'updateChatLastMessage':
        if (!u.last_message) this.detector?.onLastMessageNull(u.chat_id)
        return
      case 'updateChatPosition':
        if (u.position.list._ === 'chatListMain' && u.position.order === '0') this.detector?.onRemovedFromMainList(u.chat_id)
        return
      default:
        return
    }
  }

  private handleUser(user: Td.user, how: 'live_update' | 'refresh_sweep' = 'live_update'): void {
    if (user.type._ === 'userTypeBot') this.botUsers.add(user.id)
    const patch = normalizeUser(user)
    const obs = this.svc.merge.observeUser(this.id, this.sourceId, patch, now(), how === 'refresh_sweep' ? 'refresh_sweep' : undefined)
    this.svc.watcher.onObservation(this.id, obs, how)
    if (patch.photo) {
      const photoId = this.svc.db.prepare('SELECT photo_media_id FROM users WHERE user_id = ?').get(user.id) as { photo_media_id: number | null }
      const important = user.is_contact || this.hasPersonalChat(user.id)
      if (photoId?.photo_media_id) this.svc.media.handleIdentityPhoto(this.id, photoId.photo_media_id, important)
    }
    if (user.status) {
      const at = statusSeenAt(user.status, now())
      if (at) this.svc.merge.touchUserActive(user.id, at)
    }
  }

  private hasPersonalChat(userId: number): boolean {
    return Boolean(this.svc.db.prepare('SELECT 1 FROM chats WHERE account_id = ? AND peer_user_id = ?').get(this.id, userId))
  }

  private handleChat(chat: Td.chat): void {
    const rec = normalizeChat(chat, (uid) => this.botUsers.has(uid))
    this.chatKinds.set(chat.id, rec.kind)
    this.svc.merge.observeChat(this.id, this.sourceId, rec)
    if (rec.photo) this.keepChatPhoto(chat.id, rec.kind)
  }

  /** Fetch and pin a group's current photo, so its icon history keeps the picture (a new one arrives with updateChatPhoto). */
  private keepChatPhoto(chatId: number, kind: ChatKind): void {
    if (PERSONAL.has(kind)) return
    const c = this.svc.db.prepare('SELECT photo_media_id, message_count FROM chats WHERE account_id = ? AND chat_id = ?').get(this.id, chatId) as
      | { photo_media_id: number | null; message_count: number }
      | undefined
    if (c?.photo_media_id) this.svc.media.handleIdentityPhoto(this.id, c.photo_media_id, c.message_count > 0)
  }

  private kindOf(chatId: number): ChatKind {
    const known = this.chatKinds.get(chatId)
    if (known) return known
    const r = this.svc.db.prepare('SELECT kind FROM chats WHERE account_id = ? AND chat_id = ?').get(this.id, chatId) as { kind: ChatKind } | undefined
    if (r) this.chatKinds.set(chatId, r.kind)
    return r?.kind ?? 'private'
  }

  private ingest(m: Td.message): void {
    const kind = this.kindOf(m.chat_id)
    const policy = this.svc.settings.resolve(this.id, m.chat_id, kind)
    if (!policy.logMessages) return
    const rec = normalizeMessage(m)
    const res = this.svc.merge.upsertMessage(this.id, this.sourceId, rec)
    if (rec.senderUserId) this.svc.merge.touchUserActive(rec.senderUserId, m.date * 1000)
    this.svc.media.handleMessageMedia(
      { accountId: this.id, chatId: m.chat_id, chatKind: kind, messageKind: rec.kind, selfDestructing: rec.selfDestructing },
      res.mediaIds,
    )
    this.completeIfShort(m.chat_id, m.id, m.content)
    if (res.inserted) {
      this.log.debug({ chatId: m.chat_id, messageId: m.id, kind: rec.kind }, 'message logged')
      this.svc.bus.emit({ type: 'message', accountId: this.id, chatId: m.chat_id })
    }
  }

  private handleEdit(chatId: number, messageId: number, content: Td.MessageContent): void {
    // A call's message changes as the call goes on (a video chat ends, a group call is joined): not an edit.
    if (CALL_CONTENT_TYPES.includes(content._)) return this.reinterpret(chatId, messageId, content)
    const rec = normalizeContent(chatId, messageId, content, null)
    const res = this.svc.merge.applyEdit(this.id, this.sourceId, rec)
    if (!res) return
    this.completeIfShort(chatId, messageId, content)
    const kind = this.kindOf(chatId)
    this.svc.media.handleMessageMedia({ accountId: this.id, chatId, chatKind: kind, messageKind: rec.kind }, res.mediaIds)
    if (res.versionAdded) this.svc.bus.emit({ type: 'message', accountId: this.id, chatId })
  }

  // ----------------------------------------------------------- rich messages

  /** Telegram sends long rich messages shortened: fetch the rest and put it in place. */
  private completeIfShort(chatId: number, messageId: number, content: Td.MessageContent): void {
    if (content._ !== 'messageRichMessage' || content.message.is_full) return
    void this.bg('history', { _: 'getFullRichMessage', chat_id: chatId, message_id: messageId }, 5)
      .then((full) => this.reinterpret(chatId, messageId, { _: 'messageRichMessage', message: full }))
      .catch((e) => {
        if (!this.abort.signal.aborted) this.log.warn({ chatId, messageId, err: errMessage(e) }, 'could not get the full rich message')
      })
  }

  /** Store `content` as what the message always said (no edit recorded). */
  private reinterpret(chatId: number, messageId: number, content: Td.MessageContent): void {
    const rec = normalizeContent(chatId, messageId, content, null)
    const res = this.svc.merge.reinterpret(this.id, this.sourceId, rec)
    if (!res) return
    this.svc.media.handleMessageMedia({ accountId: this.id, chatId, chatKind: this.kindOf(chatId), messageKind: rec.kind }, res.mediaIds)
    this.svc.bus.emit({ type: 'message', accountId: this.id, chatId: this.svc.merge.chatId(this.id, chatId) })
  }

  /**
   * Rich messages saved before they were supported (as "unsupported") are
   * read again from what was saved of them; shortened ones are completed.
   */
  private upgradeRichMessages(): void {
    const rows = this.svc.db
      .prepare(
        `SELECT chat_id, message_id, kind, raw FROM messages WHERE account_id = ? AND message_id IS NOT NULL AND (
           (kind = 'other' AND json_extract(extra_json, '$.type') = 'messageRichMessage')
           OR (kind = 'rich' AND json_extract(extra_json, '$.rich.partial')))`,
      )
      .all(this.id) as { chat_id: number; message_id: number; kind: string; raw: Buffer | null }[]
    let upgraded = 0
    for (const r of rows) {
      try {
        const raw = unpackJson<Td.message | Td.MessageContent>(r.raw)
        const content = raw && '_' in raw && raw._ === 'message' ? raw.content : (raw as Td.MessageContent | null)
        if (content?._ !== 'messageRichMessage') continue
        if (r.kind === 'other') {
          this.reinterpret(r.chat_id, r.message_id, content)
          upgraded++
        }
        this.completeIfShort(r.chat_id, r.message_id, content)
      } catch (e) {
        this.log.warn({ chatId: r.chat_id, messageId: r.message_id, err: errMessage(e) }, 'could not read a saved rich message')
      }
    }
    if (rows.length) this.log.info({ upgraded, found: rows.length }, 'rich messages upgraded')
  }

  /** Group calls and video chats saved before they were understood (as "unsupported") are read again from what was saved of them. */
  private upgradeCallMessages(): void {
    const rows = this.svc.db
      .prepare(
        `SELECT chat_id, message_id, raw FROM messages WHERE account_id = ? AND message_id IS NOT NULL AND kind = 'other'
           AND json_extract(extra_json, '$.type') IN (SELECT value FROM json_each(?))`,
      )
      .all(this.id, JSON.stringify(CALL_CONTENT_TYPES)) as { chat_id: number; message_id: number; raw: Buffer | null }[]
    let upgraded = 0
    for (const r of rows) {
      try {
        const raw = unpackJson<Td.message | Td.MessageContent>(r.raw)
        const content = raw && '_' in raw && raw._ === 'message' ? raw.content : (raw as Td.MessageContent | null)
        if (!content || !CALL_CONTENT_TYPES.includes(content._)) continue
        this.reinterpret(r.chat_id, r.message_id, content)
        upgraded++
      } catch (e) {
        this.log.warn({ chatId: r.chat_id, messageId: r.message_id, err: errMessage(e) }, 'could not read a saved call')
      }
    }
    if (rows.length) this.log.info({ upgraded, found: rows.length }, 'calls upgraded')
  }

  // --------------------------------------------------------- tdlib queries

  // ---------------------------------------------------------------- files

  /**
   * Download a media file, making sure it is the right one. tdlib file ids
   * are only valid within one tdlib session (after a restart the same number
   * can mean a different file), so a reference from an earlier session is
   * re-resolved first: via the persistent remote id, the message it belongs
   * to, or the user/chat whose photo it is. The result is checked against the
   * file's unique id before it is accepted.
   */
  private async downloadVerified(ref: FileLookup, priority: number): Promise<{ path: string; fileId: number } | null> {
    const fileId = await this.currentFileId(ref)
    if (fileId === null) return null
    // Profile/chat photos and re-checks (low priority) trickle through their own slow lane.
    const lane = priority <= 4 ? 'photos' : 'media'
    const q = { _: 'downloadFile', file_id: fileId, priority: Math.max(1, Math.min(32, priority)), offset: 0, limit: 0, synchronous: true } as const
    const f = await this.bg(lane, q, priority)
    const got = f.remote?.unique_id || ''
    if (ref.uniqueId && got && got !== ref.uniqueId) throw new FileMismatchError(ref.uniqueId, got)
    return f.local.is_downloading_completed ? { path: f.local.path, fileId } : null
  }

  /** A tdlib file id for `ref` that is valid in this session; null if the file is gone; throws if unresolvable now. */
  private async currentFileId(ref: FileLookup): Promise<number | null> {
    if (ref.sessionId === this.fileSession) return ref.fileId
    const remember = (fileId: number, remoteId?: string | null) => {
      this.svc.db
        .prepare('UPDATE media_tg SET tg_file_id = ?, session_id = ?, tg_remote_id = coalesce(?, tg_remote_id) WHERE media_id = ? AND account_id = ?')
        .run(fileId, this.fileSession, remoteId ?? null, ref.mediaId, this.id)
      return fileId
    }
    const matches = (f: Td.file | undefined | null) => Boolean(f && (!ref.uniqueId || f.remote?.unique_id === ref.uniqueId))
    // A lookup that failed for a reason other than "not found" means we can't be sure the file is gone.
    let uncertain = false
    const note = (e: unknown) => {
      const code = (e as { code?: number }).code
      if (code !== 400 && code !== 404) uncertain = true
    }

    // 1. Persistent remote id.
    if (ref.remoteId) {
      try {
        const f = await this.invoke({ _: 'getRemoteFile', remote_file_id: ref.remoteId })
        if (matches(f)) return remember(f.id)
      } catch {
        // expired or unknown: try the other ways
      }
    }
    // 2. The message(s) it was attached to.
    const msgs = this.svc.db
      .prepare(
        `SELECT m.chat_id, m.message_id FROM message_media mm JOIN messages m ON m.id = mm.message_rowid
         WHERE mm.media_id = ? AND m.account_id = ? AND m.message_id IS NOT NULL AND m.deleted_at IS NULL LIMIT 3`,
      )
      .all(ref.mediaId, this.id) as { chat_id: number; message_id: number }[]
    for (const m of msgs) {
      try {
        const msg = await this.bg('history', { _: 'getMessage', chat_id: m.chat_id, message_id: m.message_id }, 1)
        const r = normalizeMessage(msg).media.find((x) => x.tgUniqueId === ref.uniqueId)
        if (r?.tgFileId) return remember(r.tgFileId, r.tgRemoteId)
      } catch (e) {
        note(e) // 404 = message gone
      }
    }
    // 3. A user's or chat's current photo.
    const user = this.svc.db.prepare('SELECT user_id FROM users WHERE photo_media_id = ? LIMIT 1').get(ref.mediaId) as { user_id: number } | undefined
    if (user) {
      try {
        const u = await this.bg('users', { _: 'getUser', user_id: user.user_id }, 1)
        if (matches(u.profile_photo?.big)) return remember(u.profile_photo!.big.id, u.profile_photo!.big.remote.id)
      } catch (e) {
        note(e)
      }
    }
    const chat = this.svc.db.prepare('SELECT chat_id FROM chats WHERE account_id = ? AND photo_media_id = ? LIMIT 1').get(this.id, ref.mediaId) as
      | { chat_id: number }
      | undefined
    if (chat) {
      try {
        const c = await this.bg('history', { _: 'getChat', chat_id: chat.chat_id }, 1)
        if (matches(c.photo?.big)) return remember(c.photo!.big.id, c.photo!.big.remote.id)
      } catch (e) {
        note(e)
      }
    }
    // Everything that referenced it answered, and none has this file any more
    // (e.g. an old profile photo that has since been replaced): it's gone.
    if (!uncertain) return null
    throw new StaleFileRefError(ref.mediaId)
  }

  /** Confirm with Telegram that a chat has no messages at all. */
  private async historyIsEmpty(chatId: number): Promise<boolean> {
    try {
      const chat = await this.bg('history', { _: 'getChat', chat_id: chatId }, 20)
      if (chat.last_message) return false
    } catch {
      return false // chat unknown/inaccessible: not proof of a wipe
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const h = await this.bg('history', { _: 'getChatHistory', chat_id: chatId, from_message_id: 0, offset: 0, limit: 10, only_local: false }, 20)
      if (h.messages.some(Boolean)) return false
      await sleep(1500)
    }
    return true
  }

  /** Re-fetch a user from Telegram (deleted-account sweep). */
  private async refreshUser(userId: number): Promise<void> {
    const user = await this.bg('users', { _: 'getUser', user_id: userId })
    this.handleUser(user, 'refresh_sweep') // identity, deletion check, profile photo
    if (user.type._ === 'userTypeDeleted') return
    const full = await this.bg('users', { _: 'getUserFullInfo', user_id: userId }).catch((e: unknown) => {
      this.log.debug({ userId, err: errMessage(e) }, 'getUserFullInfo failed')
      return null
    })
    if (full) this.svc.merge.observeUser(this.id, this.sourceId, { userId, bio: full.bio?.text ?? null })
  }

  /** Pull a chat's server history into the log (for chats that predate Safetygram). */
  backfill(chatId: number): BackfillStatus {
    const existing = this.backfills.get(chatId)
    if (existing?.state === 'running') {
      this.log.info({ chatId, fetched: existing.fetched, historyQueue: this.lanes?.history.pending ?? 0 }, 'chat history download already running')
      return existing
    }
    const status: BackfillStatus = { chatId, state: 'running', fetched: 0, inserted: 0, oldestDate: null, restored: 0, missing: 0 }
    this.backfills.set(chatId, status)
    void (async () => {
      let opened = false
      try {
        const kind = this.kindOf(chatId)
        const lane = this.lanes?.history
        this.log.info(
          { chatId, kind, historyQueue: lane?.pending ?? 0, pausedUntil: lane?.pausedUntilMs || undefined },
          'chat history download requested; looking up the chat',
        )
        await this.loadChatForHistory(chatId, kind)
        this.log.debug({ chatId }, 'chat found; opening it')
        await this.bg('history', { _: 'openChat', chat_id: chatId }, 5).then(
          () => (opened = true),
          () => undefined, // only helps tdlib fetch; history works without it
        )
        this.log.info({ chatId, opened }, 'downloading chat history')
        const startedAt = Math.floor(now() / 1000)
        const present = new Set<number>()
        let from = 0
        let emptyFirst = 0
        let page = 0
        for (;;) {
          if (this.abort.signal.aborted || status.state === 'cancelled') {
            status.state = 'cancelled'
            this.log.info({ chatId, fetched: status.fetched, inserted: status.inserted }, 'chat history download cancelled')
            return
          }
          page++
          const asked = Date.now()
          this.log.debug({ chatId, page, from, fetched: status.fetched }, 'asking Telegram for a page of chat history')
          const h = await this.bg('history', { _: 'getChatHistory', chat_id: chatId, from_message_id: from, offset: 0, limit: 100, only_local: false }, 5)
          // Only older messages than the last one seen (guards against tdlib handing the same one back).
          const msgs = h.messages.filter((m): m is Td.message => Boolean(m) && (from === 0 || m!.id < from))
          this.log.debug(
            { chatId, page, from, got: h.messages.length, kept: msgs.length, total: h.total_count, tookMs: Date.now() - asked, oldest: msgs.at(-1)?.date },
            'chat history page received',
          )
          if (!msgs.length) {
            // tdlib can answer the first request for a chat it hasn't synced yet with nothing: give it a moment.
            if (from === 0 && emptyFirst++ < 3) {
              this.log.debug({ chatId, attempt: emptyFirst }, 'first history page was empty; trying again')
              await sleep(1500 * emptyFirst)
              continue
            }
            this.log.debug({ chatId, page, from, got: h.messages.length }, 'no older messages: history download reached the start')
            break
          }
          if (page % 20 === 0) this.log.info({ chatId, page, fetched: status.fetched, inserted: status.inserted, oldestDate: status.oldestDate }, 'chat history download progress')
          for (const m of msgs) {
            if ((status.state as BackfillStatus['state']) === 'cancelled') break // e.g. the chat was deleted while this page was on its way
            const rec = normalizeMessage(m)
            const res = this.svc.merge.upsertMessage(this.id, this.sourceId, rec)
            this.svc.media.handleMessageMedia({ accountId: this.id, chatId, chatKind: kind, messageKind: rec.kind }, res.mediaIds)
            this.completeIfShort(m.chat_id, m.id, m.content)
            // Telegram has it, so it isn't deleted.
            status.restored += this.svc.merge.confirmPresent(this.id, chatId, [res.rowid], startedAt)
            present.add(res.rowid)
            status.fetched++
            if (res.inserted) status.inserted++
            status.oldestDate = m.date
            from = Math.min(from || m.id, m.id)
          }
        }
        // The whole history came down: what we have that it didn't bring is deleted.
        if (status.oldestDate !== null && this.historyIsWhole(chatId, kind)) {
          status.missing = this.svc.merge.markMissingFromHistory(this.id, chatId, present, status.oldestDate, startedAt).length
        }
        status.state = 'done'
        this.log.info({ chatId, fetched: status.fetched, inserted: status.inserted, restored: status.restored, missing: status.missing }, 'chat history downloaded')
        this.svc.bus.emit({ type: 'message', accountId: this.id, chatId })
      } catch (e) {
        status.state = 'failed'
        status.error = errMessage(e)
        const code = (e as { code?: unknown }).code
        this.log.warn({ chatId, code, err: status.error, fetched: status.fetched, oldestDate: status.oldestDate }, 'chat history download failed')
      } finally {
        if (opened) void this.bg('history', { _: 'closeChat', chat_id: chatId }, 1).catch(() => undefined)
      }
    })()
    return status
  }

  /**
   * Can a history download of this chat show which of its messages are gone?
   * Not for secret chats (Telegram keeps no history of them), nor when
   * another Telegram chat was merged into it (e.g. a deleted account's chat
   * with the person's new one): its messages were never in this chat's history.
   */
  private historyIsWhole(chatId: number, kind: ChatKind): boolean {
    if (kind === 'secret') return false
    const into = this.svc.merge.chatId(this.id, chatId)
    const merged = this.svc.db.prepare('SELECT from_chat_id AS id FROM chat_aliases WHERE account_id = ? AND to_chat_id = ?').all(this.id, into) as { id: number }[]
    return merged.every((m) => m.id === chatId || isSyntheticChat(m.id))
  }

  /**
   * Make sure tdlib knows the chat before asking for its history: after a
   * restart it only knows the chats it has loaded (old or archived ones may not
   * be), and answers "Chat not found" for the rest.
   */
  private async loadChatForHistory(chatId: number, kind: ChatKind): Promise<void> {
    if (isSyntheticChat(chatId)) {
      throw new Error(
        'This chat was made by an import, so Telegram doesn’t know it. Merge it with the same chat as Telegram has it (the merge button) and download from there.',
      )
    }
    const ok = await this.bg('history', { _: 'getChat', chat_id: chatId }, 5).then(
      () => true,
      () => false,
    )
    if (ok) return
    this.log.debug({ chatId, kind }, 'tdlib does not know this chat yet; asking Telegram for it')
    const create: Td.$Function | null =
      kind === 'private' || kind === 'bot'
        ? { _: 'createPrivateChat', user_id: chatId, force: false }
        : kind === 'supergroup' || kind === 'channel'
          ? { _: 'createSupergroupChat', supergroup_id: -chatId - 1_000_000_000_000, force: false }
          : kind === 'basic_group'
            ? { _: 'createBasicGroupChat', basic_group_id: -chatId, force: false }
            : null
    if (create) {
      try {
        await this.bg('history', create as never, 5)
        return
      } catch (e) {
        throw new Error(`This chat is not available to this account on Telegram (left, deleted or never joined): ${errMessage(e)}`)
      }
    }
    throw new Error('This chat is not available to this account on Telegram')
  }

  cancelBackfill(chatId: number): void {
    const s = this.backfills.get(chatId)
    if (s?.state === 'running') {
      s.state = 'cancelled'
      this.log.info({ chatId, fetched: s.fetched }, 'chat history download cancel requested')
    }
  }

  /** Stop a running history download and forget its status (the chat is being deleted). */
  dropBackfill(chatId: number): void {
    this.cancelBackfill(chatId)
    this.backfills.delete(chatId)
  }
}

// ------------------------------------------------------------ auth helpers

function codeTypeName(t: Td.AuthenticationCodeType): string {
  return t._.replace('authenticationCodeType', '')
}

function codeDelivery(t: Td.AuthenticationCodeType): CodeDelivery {
  const d: CodeDelivery = { type: codeTypeName(t), length: 'length' in t ? t.length : 0 }
  if (t._ === 'authenticationCodeTypeMissedCall') d.phonePrefix = t.phone_number_prefix
  if (t._ === 'authenticationCodeTypeFragment') d.url = t.url
  if (t._ === 'authenticationCodeTypeSmsWord') d.firstLetters = t.first_letter
  if (t._ === 'authenticationCodeTypeSmsPhrase') d.firstLetters = t.first_word
  return d
}

function describeDelivery(t: Td.AuthenticationCodeType): string {
  switch (t._) {
    case 'authenticationCodeTypeTelegramMessage':
      return 'sent as a Telegram message to your other logged-in devices, not by SMS'
    case 'authenticationCodeTypeSms':
    case 'authenticationCodeTypeSmsWord':
    case 'authenticationCodeTypeSmsPhrase':
      return 'sent by SMS'
    case 'authenticationCodeTypeCall':
      return 'by phone call'
    case 'authenticationCodeTypeFlashCall':
    case 'authenticationCodeTypeMissedCall':
      return 'by missed call'
    case 'authenticationCodeTypeFragment':
      return 'via fragment.com'
    default:
      return `via ${codeTypeName(t)} (official apps only; resend to get another method)`
  }
}

/** For logs: keep the country/prefix and the last two digits. */
function maskPhone(p: string): string {
  return p.length <= 6 ? '***' : `${p.slice(0, 3)}***${p.slice(-2)}`
}
