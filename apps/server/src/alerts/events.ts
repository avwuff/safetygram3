import type { EventDTO, EventKind } from '@safetygram/shared'
import type { Bus } from '../bus.ts'
import type { DB } from '../db/db.ts'
import type { Directory } from '../directory.ts'
import type { Logger } from '../log.ts'
import type { SettingsStore } from '../settings.ts'
import { now } from '../util.ts'
import type { AlertMessage, AlertSender } from './channels.ts'

export interface NewEvent {
  accountId: number
  kind: EventKind
  chatId?: number | null
  userId?: number | null
  detail?: Record<string, unknown>
  /** Show in the feed but never alert. */
  silent?: boolean
  at?: number
}

interface EventRow {
  id: number
  account_id: number
  at: number
  chat_id: number | null
  user_id: number | null
  kind: EventKind
  detail_json: string | null
  alerted_at: number | null
  dismissed_at: number | null
  silent: number
}

const FEED_ONLY = new Set<EventKind>(['name_changed', 'username_changed'])
/** Events about messages deleted in a group or channel (left out unless alerts.groupMessageDeletions). */
const GROUP_DELETION = `(kind = 'messages_deleted' AND EXISTS (SELECT 1 FROM chats c WHERE c.account_id = events.account_id AND c.chat_id = events.chat_id
  AND c.kind IN ('basic_group', 'supergroup', 'channel')))`
const fmtCount = (n: unknown) => (typeof n === 'number' ? n.toLocaleString('en-US') : '?')
const fmtDate = (ms: unknown) => (typeof ms === 'number' ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '?')

/** Records events (the in-app feed) and decides which ones become external alerts. */
export class EventService {
  private digestTimer: NodeJS.Timeout | null = null
  private readonly db: DB
  private readonly dir: Directory
  private readonly settings: SettingsStore
  private readonly bus: Bus
  private readonly sender: AlertSender
  private readonly log: Logger
  private readonly clock: () => number

  constructor(db: DB, dir: Directory, settings: SettingsStore, bus: Bus, sender: AlertSender, log: Logger, clock: () => number = now) {
    this.db = db
    this.dir = dir
    this.settings = settings
    this.bus = bus
    this.sender = sender
    this.log = log
    this.clock = clock
  }

  record(e: NewEvent): EventDTO {
    const at = e.at ?? this.clock()
    const hidden = e.kind === 'messages_deleted' && !this.settings.getGlobal().alerts.groupMessageDeletions && this.isGroup(e.accountId, e.chatId ?? null)
    const silent = e.silent || hidden || FEED_ONLY.has(e.kind)
    const id = Number(
      this.db
        .prepare('INSERT INTO events (account_id, at, chat_id, user_id, kind, detail_json, silent) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(e.accountId, at, e.chatId ?? null, e.userId ?? null, e.kind, JSON.stringify(e.detail ?? {}), silent ? 1 : 0).lastInsertRowid,
    )
    const dto = this.get(id)!
    // A hidden one still changes what the chat shows (the deleted messages), but isn't news.
    if (hidden) this.bus.emit({ type: 'message', accountId: e.accountId, chatId: e.chatId! })
    else this.bus.emit({ type: 'event', event: dto })
    if (!silent && this.isInstant(e.kind)) void this.alert([dto])
    return dto
  }

  private isGroup(accountId: number, chatId: number | null): boolean {
    if (chatId === null) return false
    const c = this.db.prepare('SELECT kind FROM chats WHERE account_id = ? AND chat_id = ?').get(accountId, chatId) as { kind: string } | undefined
    return c?.kind === 'basic_group' || c?.kind === 'supergroup' || c?.kind === 'channel'
  }

  private isInstant(kind: EventKind): boolean {
    const a = this.settings.getGlobal().alerts
    switch (kind) {
      case 'messages_deleted':
        return a.messageDeletions === 'instant'
      case 'login':
      case 'login_failed':
        return a.logins
      default:
        return true
    }
  }

  get(id: number): EventDTO | null {
    const r = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined
    return r ? this.toDTO(r) : null
  }

  list(opts: { before?: number; kind?: string; accountId?: number; userId?: number; chatId?: number; limit?: number }): EventDTO[] {
    const where: string[] = []
    const args: unknown[] = []
    if (opts.before) (where.push('id < ?'), args.push(opts.before))
    if (opts.kind) (where.push('kind = ?'), args.push(opts.kind))
    if (opts.accountId) (where.push('account_id = ?'), args.push(opts.accountId))
    if (opts.userId) (where.push('user_id = ?'), args.push(opts.userId))
    if (opts.chatId) (where.push('chat_id = ?'), args.push(opts.chatId))
    if (!this.settings.getGlobal().alerts.groupMessageDeletions) where.push(`NOT ${GROUP_DELETION}`)
    const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`
    args.push(Math.min(opts.limit ?? 50, 200))
    return (this.db.prepare(sql).all(...args) as EventRow[]).map((r) => this.toDTO(r))
  }

  dismiss(id: number): void {
    this.db.prepare('UPDATE events SET dismissed_at = ? WHERE id = ?').run(this.clock(), id)
  }

  toDTO(r: EventRow): EventDTO {
    const detail = r.detail_json ? (JSON.parse(r.detail_json) as Record<string, unknown>) : {}
    return {
      id: r.id,
      accountId: r.account_id,
      at: r.at,
      chatId: r.chat_id,
      userId: r.user_id,
      kind: r.kind,
      title: this.title(r, detail),
      detail,
      alertedAt: r.alerted_at,
      dismissedAt: r.dismissed_at,
      link: r.chat_id !== null ? `/chats/${r.account_id}/${r.chat_id}` : r.user_id !== null ? `/people/${r.user_id}` : null,
    }
  }

  private title(r: EventRow, d: Record<string, unknown>): string {
    const chat = r.chat_id !== null ? this.dir.chatTitle(r.account_id, r.chat_id) : ''
    const who = r.user_id !== null ? (this.dir.identity(r.user_id)?.displayName ?? `User ${r.user_id}`) : ''
    switch (r.kind) {
      case 'chat_wiped':
        return `🚨 Chat wiped: ${chat}`
      case 'chat_wiped_offline':
        return `🚨 Chat wiped while offline: ${chat}`
      case 'messages_deleted':
        return `🗑 ${fmtCount(d.count)} message${d.count === 1 ? '' : 's'} deleted in ${chat}`
      case 'account_deleted':
        return `👻 Account deleted: ${who}`
      case 'name_changed':
        return `✏️ Name changed: ${String(d.from)} → ${String(d.to)}`
      case 'username_changed':
        return `✏️ ${who}: @${String(d.from ?? '—')} → @${String(d.to ?? '—')}`
      case 'login':
        return `🔐 Web login from ${String(d.ip ?? '?')}`
      case 'login_failed':
        return `⚠️ Failed web login from ${String(d.ip ?? '?')}`
      case 'possible_reregistration':
        return `❓ ${who} may be ${String(d.previousName ?? 'a deleted account')}`
    }
  }

  private body(e: EventDTO): string {
    const d = e.detail
    const lines: string[] = []
    if (e.accountId && this.dir.accountCount() > 1) lines.push(`[${this.dir.accountLabel(e.accountId)}]`)
    switch (e.kind) {
      case 'chat_wiped':
        lines.push(`${fmtCount(d.preserved)} messages kept in the archive.`)
        lines.push('Telegram does not report who wiped the chat. Dismiss this alert if you wiped it.')
        break
      case 'chat_wiped_offline':
        lines.push(`Wiped between ${fmtDate(d.since)} and ${fmtDate(d.until)}.`)
        lines.push(`${fmtCount(d.preserved)} messages kept in the archive.`)
        break
      case 'account_deleted': {
        const parts: string[] = []
        if (d.username) parts.push(`@${String(d.username)}`)
        if (d.phone) parts.push(`+${String(d.phone)}`)
        if (parts.length) lines.push(parts.join(', '))
        if (d.lastActiveAt) lines.push(`Last active: ${fmtDate(d.lastActiveAt)}`)
        if (typeof d.messages === 'number') lines.push(`Logged messages: ${fmtCount(d.messages)}`)
        if (d.window) lines.push('Detected by a periodic check. The account was deleted after it was last seen.')
        break
      }
      case 'messages_deleted':
        if (Array.isArray(d.preview) && d.preview.length) lines.push(...(d.preview as string[]).map((t) => `• ${t}`))
        break
      case 'possible_reregistration':
        lines.push('Same phone number as a deleted account. Open the alert to confirm or dismiss.')
        break
      default:
        break
    }
    return lines.join('\n')
  }

  private link(e: EventDTO): string | null {
    const base = this.settings.getGlobal().alerts.publicUrl.replace(/\/+$/, '')
    return base && e.link ? base + e.link : null
  }

  private async alert(events: EventDTO[]): Promise<void> {
    const cfg = this.settings.getGlobal().alerts
    for (const e of events) {
      const msg: AlertMessage = { title: e.title, body: this.body(e), link: this.link(e) }
      try {
        await this.sender.send(cfg, e.accountId, msg)
      } finally {
        this.db.prepare('UPDATE events SET alerted_at = ? WHERE id = ?').run(this.clock(), e.id)
      }
    }
  }

  /** Send a test alert through every enabled channel. */
  async test(accountId: number) {
    return this.sender.send(this.settings.getGlobal().alerts, accountId, {
      title: '✅ Safetygram test alert',
      body: 'Alerts are working.',
      link: this.settings.getGlobal().alerts.publicUrl || null,
    })
  }

  discoverBotChats(token: string) {
    return this.sender.discoverBotChats(token)
  }

  /** Hourly digest of single-message deletions. */
  async flushDigest(): Promise<void> {
    if (this.settings.getGlobal().alerts.messageDeletions !== 'hourly') return
    const rows = this.db
      .prepare(
        `SELECT * FROM events WHERE kind = 'messages_deleted' AND alerted_at IS NULL AND silent = 0
         ${this.settings.getGlobal().alerts.groupMessageDeletions ? '' : `AND NOT ${GROUP_DELETION}`} ORDER BY id`,
      )
      .all() as EventRow[]
    if (!rows.length) return
    const byAccount = new Map<number, EventRow[]>()
    for (const r of rows) byAccount.set(r.account_id, [...(byAccount.get(r.account_id) ?? []), r])
    const cfg = this.settings.getGlobal().alerts
    for (const [accountId, list] of byAccount) {
      const lines = list.map((r) => this.toDTO(r).title)
      const total = list.reduce((n, r) => n + (Number((JSON.parse(r.detail_json ?? '{}') as { count?: number }).count) || 0), 0)
      const prefix = this.dir.accountCount() > 1 ? `[${this.dir.accountLabel(accountId)}] ` : ''
      const base = cfg.publicUrl.replace(/\/+$/, '')
      await this.sender.send(cfg, accountId, {
        title: `${prefix}🗑 ${fmtCount(total)} deleted message${total === 1 ? '' : 's'} in the last hour`,
        body: lines.slice(0, 20).join('\n') + (lines.length > 20 ? `\n… and ${lines.length - 20} more` : ''),
        link: base ? `${base}/deleted` : null,
      })
      const st = this.db.prepare('UPDATE events SET alerted_at = ? WHERE id = ?')
      for (const r of list) st.run(this.clock(), r.id)
    }
  }

  startDigest(intervalMs = 3_600_000): void {
    this.digestTimer = setInterval(() => void this.flushDigest().catch((e) => this.log.error(e, 'digest failed')), intervalMs)
    this.digestTimer.unref()
  }

  stop(): void {
    if (this.digestTimer) clearInterval(this.digestTimer)
  }
}
