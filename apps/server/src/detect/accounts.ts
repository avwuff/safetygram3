import type { EventService } from '../alerts/events.ts'
import type { DB } from '../db/db.ts'
import type { Directory } from '../directory.ts'
import type { UserObservation } from '../ingest/merge.ts'
import type { Logger } from '../log.ts'
import type { MediaService } from '../media/service.ts'
import type { SettingsStore } from '../settings.ts'
import { errMessage, now, sleep } from '../util.ts'

export type RefreshUser = (userId: number) => Promise<void>

/**
 * Deleted-account handling: alerts (scoped by settings), media pinning, the
 * periodic refresh sweep, and re-registration hints.
 */
export class AccountWatcher {
  private readonly db: DB
  private readonly dir: Directory
  private readonly settings: SettingsStore
  private readonly events: EventService
  private readonly media: MediaService
  private readonly log: Logger
  private readonly clock: () => number

  constructor(db: DB, dir: Directory, settings: SettingsStore, events: EventService, media: MediaService, log: Logger, clock: () => number = now) {
    this.db = db
    this.dir = dir
    this.settings = settings
    this.events = events
    this.media = media
    this.log = log
    this.clock = clock
  }

  /** Called after every user observation from any account. */
  onObservation(accountId: number, obs: UserObservation, how: 'live_update' | 'refresh_sweep' | 'imported'): void {
    if (obs.becameDeleted) this.handleDeleted(accountId, obs.userId, how)
    if (obs.nameChanged && this.isRelevant(accountId, obs.userId)) {
      this.events.record({ accountId, kind: 'name_changed', userId: obs.userId, detail: obs.nameChanged })
    }
    if (obs.usernameChanged && this.isRelevant(accountId, obs.userId)) {
      this.events.record({ accountId, kind: 'username_changed', userId: obs.userId, detail: obs.usernameChanged })
    }
    if (obs.isNew) this.checkReregistration(accountId, obs.userId)
  }

  /** Users we have a personal chat with, or contacts. */
  private isRelevant(accountId: number, userId: number): boolean {
    const r = this.db
      .prepare(
        `SELECT (SELECT count(*) FROM chats WHERE account_id = ? AND peer_user_id = ? AND message_count > 0) AS chats,
                (SELECT is_contact FROM users WHERE user_id = ?) AS contact`,
      )
      .get(accountId, userId, userId) as { chats: number; contact: number | null }
    return r.chats > 0 || r.contact === 1
  }

  private handleDeleted(accountId: number, userId: number, how: string): void {
    this.media.pinForUser(userId)
    const scope = this.settings.getGlobal().alerts.accountDeletion
    const u = this.db.prepare('SELECT username, phone, is_contact, last_active_at FROM users WHERE user_id = ?').get(userId) as {
      username: string | null
      phone: string | null
      is_contact: number
      last_active_at: number | null
    }
    const personal = this.db
      .prepare(
        `SELECT c.account_id, c.chat_id, c.message_count, (SELECT policy_json FROM chat_policies p WHERE p.account_id = c.account_id AND p.chat_id = c.chat_id) AS policy
         FROM chats c WHERE c.peer_user_id = ? AND c.message_count > 0`,
      )
      .all(userId) as { account_id: number; chat_id: number; message_count: number; policy: string | null }[]
    const groupMessages = (
      this.db
        .prepare(
          `SELECT count(*) AS c FROM messages m JOIN chats c ON c.account_id = m.account_id AND c.chat_id = m.chat_id
           WHERE m.sender_user_id = ? AND c.kind IN ('basic_group', 'supergroup')`,
        )
        .get(userId) as { c: number }
    ).c
    const watched = personal.some((p) => p.policy && (JSON.parse(p.policy) as { watch?: boolean }).watch)
    const inScope =
      watched ||
      (scope.privatePartners && personal.length > 0) ||
      (scope.contacts && u.is_contact === 1) ||
      (scope.groupMembers && groupMessages > 0)
    const messages = personal.reduce((n, p) => n + p.message_count, 0)
    const chat = personal.find((p) => p.account_id === accountId) ?? personal[0]
    this.events.record({
      accountId: chat?.account_id ?? accountId,
      kind: 'account_deleted',
      userId,
      chatId: chat?.chat_id ?? null,
      silent: !inScope || how === 'imported',
      detail: {
        username: u.username,
        phone: u.phone,
        lastActiveAt: u.last_active_at,
        messages,
        groupMessages,
        how,
        window: how === 'refresh_sweep',
      },
    })
    this.log.info({ userId, inScope, how }, 'account deletion detected')
  }

  private checkReregistration(accountId: number, userId: number): void {
    const u = this.db.prepare('SELECT phone FROM users WHERE user_id = ?').get(userId) as { phone: string | null } | undefined
    if (!u?.phone) return
    const prev = this.db
      .prepare('SELECT user_id FROM users WHERE phone = ? AND user_id <> ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 1')
      .get(u.phone, userId) as { user_id: number } | undefined
    if (!prev) return
    this.events.record({
      accountId,
      kind: 'possible_reregistration',
      userId,
      detail: { previousUserId: prev.user_id, previousName: this.dir.identity(prev.user_id)?.displayName },
    })
  }

  /**
   * Periodic refresh: re-fetch people we care about, least-recently refreshed
   * first, so deletions Telegram didn't push still get noticed.
   */
  /**
   * Refresh the people whose deletion we'd alert on (chat partners, contacts,
   * watched-group members), least recently refreshed first. With `staleBefore`,
   * only users not refreshed since then.
   */
  async sweep(
    accountId: number,
    refresh: RefreshUser,
    opts: { limit?: number; delayMs?: number; signal?: AbortSignal; staleBefore?: number } = {},
  ): Promise<number> {
    const scope = this.settings.getGlobal().alerts.accountDeletion
    const rows = this.db
      .prepare(
        `SELECT u.user_id FROM users u
         WHERE u.deleted_at IS NULL AND u.is_bot = 0 AND coalesce(u.last_refreshed_at, 0) < ? AND (
           EXISTS (SELECT 1 FROM chats c WHERE c.account_id = ? AND c.peer_user_id = u.user_id AND c.message_count > 0)
           OR (? AND u.is_contact = 1)
           OR EXISTS (SELECT 1 FROM chat_policies p JOIN chats c ON c.account_id = p.account_id AND c.chat_id = p.chat_id
                      WHERE p.account_id = ? AND c.peer_user_id = u.user_id AND json_extract(p.policy_json, '$.watch') = 1))
         ORDER BY coalesce(u.last_refreshed_at, 0), coalesce(u.last_active_at, 0)
         LIMIT ?`,
      )
      .all(opts.staleBefore ?? Number.MAX_SAFE_INTEGER, accountId, scope.contacts ? 1 : 0, accountId, opts.limit ?? 200) as { user_id: number }[]
    let done = 0
    for (const r of rows) {
      if (opts.signal?.aborted) break
      try {
        await refresh(r.user_id)
      } catch (e) {
        if (opts.signal?.aborted) break // session stopping: don't mark as refreshed
        this.log.debug({ userId: r.user_id, err: errMessage(e) }, 'user refresh failed')
      }
      this.db.prepare('UPDATE users SET last_refreshed_at = ? WHERE user_id = ?').run(this.clock(), r.user_id)
      done++
      if (opts.delayMs ?? 2000) await sleep(opts.delayMs ?? 2000, opts.signal)
    }
    return done
  }
}
