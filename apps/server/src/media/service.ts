import type { ChatKind, MediaKind, MediaPolicy } from '@safetygram/shared'
import { MEDIA_KINDS } from '@safetygram/shared'
import type { DB } from '../db/db.ts'
import type { Logger } from '../log.ts'
import type { SettingsStore } from '../settings.ts'
import { errMessage, now } from '../util.ts'
import { type MediaRepairResult, repairMedia } from './repair.ts'
import { extOfMime, type MediaStore, mimeOf, pickExt } from './store.ts'

/** Everything known about where a media file lives on Telegram, for one account. */
export interface FileLookup {
  mediaId: number
  /** Telegram's stable id for the file contents; downloads are checked against it. */
  uniqueId: string | null
  /** tdlib file id, valid only in tdlib session `sessionId`. */
  fileId: number
  sessionId: string | null
  /** Persistent remote id (getRemoteFile), if known. */
  remoteId: string | null
}

/** What the media service needs from a Telegram session. */
export interface TdFileOps {
  /**
   * Download the file. Resolves to the local path and the (current) tdlib file
   * id, or null if the file no longer exists on Telegram. Throws
   * StaleFileRefError if no valid reference can be found right now, and
   * FileMismatchError if Telegram returned a different file.
   */
  download(ref: FileLookup, priority: number): Promise<{ path: string; fileId: number } | null>
  /** Free tdlib's own copy once the file is in the store. */
  deleteLocal(fileId: number): Promise<void>
}

/** No usable file reference in the current tdlib session (yet). */
export class StaleFileRefError extends Error {
  constructor(mediaId: number) {
    super(`no current Telegram reference for media ${mediaId}; will retry when it is seen again`)
  }
}

/** Telegram handed back a different file than the one we asked for. */
export class FileMismatchError extends Error {
  constructor(expected: string, got: string) {
    super(`downloaded file does not match (expected ${expected}, got ${got})`)
  }
}

interface Job {
  accountId: number
  mediaId: number
  priority: number
  /** Re-download a stored file to check it is the right one (stored before verification existed). */
  verify?: boolean
}

interface MediaRow {
  id: number
  kind: string
  state: string
  size: number | null
  mime: string | null
  file_name: string | null
  sha256: Buffer | null
  ext: string | null
  purge_after: number | null
  pinned: number
  verified: number
  tg_unique_id: string | null
  attempts: number
}

const DAY = 86_400_000
/**
 * Waits before each retry of a download that failed for a passing reason
 * (network trouble, no current Telegram reference). After the last one the
 * file stays failed until someone fetches it by hand.
 */
export const RETRY_DELAYS_MS = [60_000, 10 * 60_000, 3_600_000, 6 * 3_600_000, DAY]
/** How often due retries are looked for. */
const RETRY_CHECK_MS = 60_000
/** Errors that mean the account's Telegram session stopped, not that the download failed. */
const SESSION_STOPPED = /^Telegram session (stopped|is not running)$/
const IDENTITY_KINDS = new Set(['profile_photo', 'chat_photo'])
/** Jobs at or below this priority are background (profile/chat photos). */
const LOW_PRIORITY = 4
const isMediaKind = (k: string): k is MediaKind => (MEDIA_KINDS as readonly string[]).includes(k)

export interface MediaDecisionContext {
  accountId: number
  chatId: number
  chatKind: ChatKind
  /** The message's content kind (thumbnails follow their parent). */
  messageKind: string
  selfDestructing?: boolean
}

/**
 * Applies media policies, runs the download queue, moves finished downloads
 * into the content-addressed store, and purges expired media.
 */
export class MediaService {
  private ops = new Map<number, TdFileOps>()
  private queue: Job[] = []
  private queued = new Set<number>()
  private active = 0
  private activeLow = 0
  private readonly concurrency: number
  private sweepTimer: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private readonly db: DB
  private readonly store: MediaStore
  private readonly settings: SettingsStore
  private readonly log: Logger
  private readonly clock: () => number
  private idleWaiters: (() => void)[] = []

  constructor(db: DB, store: MediaStore, settings: SettingsStore, log: Logger, opts: { concurrency?: number; clock?: () => number } = {}) {
    this.db = db
    this.store = store
    this.settings = settings
    this.log = log
    this.concurrency = opts.concurrency ?? 3
    this.clock = opts.clock ?? now
  }

  attach(accountId: number, ops: TdFileOps): void {
    this.ops.set(accountId, ops)
    // Resume anything queued before a restart (file refs are re-resolved on download).
    const rows = this.db
      .prepare(`SELECT m.id FROM media m JOIN media_tg t ON t.media_id = m.id AND t.account_id = ? WHERE m.state = 'queued'`)
      .all(accountId) as { id: number }[]
    for (const r of rows) this.enqueue({ accountId, mediaId: r.id, priority: 8 })
    // Re-check files stored before downloads were verified, slowly in the background.
    const unverified = this.db
      .prepare(`SELECT m.id FROM media m JOIN media_tg t ON t.media_id = m.id AND t.account_id = ? WHERE m.state = 'stored' AND m.verified = 0`)
      .all(accountId) as { id: number }[]
    for (const r of unverified) this.enqueue({ accountId, mediaId: r.id, priority: 1, verify: true })
    if (unverified.length) this.log.info({ accountId, count: unverified.length }, 're-checking media saved before download verification')
  }

  detach(accountId: number): void {
    this.ops.delete(accountId)
    // Forget the dropped jobs entirely, so attach() can queue them again.
    for (const j of this.queue) if (j.accountId === accountId) this.queued.delete(j.mediaId)
    this.queue = this.queue.filter((j) => j.accountId !== accountId)
  }

  private row(mediaId: number): MediaRow | undefined {
    return this.db.prepare('SELECT * FROM media WHERE id = ?').get(mediaId) as MediaRow | undefined
  }

  private lookup(mediaId: number, accountId: number): FileLookup | null {
    const r = this.db
      .prepare(
        `SELECT t.tg_file_id, t.tg_remote_id, t.session_id, m.tg_unique_id FROM media_tg t JOIN media m ON m.id = t.media_id
         WHERE t.media_id = ? AND t.account_id = ?`,
      )
      .get(mediaId, accountId) as { tg_file_id: number; tg_remote_id: string | null; session_id: string | null; tg_unique_id: string | null } | undefined
    if (!r) return null
    return { mediaId, uniqueId: r.tg_unique_id, fileId: r.tg_file_id, sessionId: r.session_id, remoteId: r.tg_remote_id }
  }

  private hasRef(mediaId: number, accountId: number): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM media_tg WHERE media_id = ? AND account_id = ?').get(mediaId, accountId))
  }

  private retentionPurgeAfter(days: number | null): number | null {
    return days === null ? null : this.clock() + days * DAY
  }

  /** Decide what to do with media just linked to a message. */
  handleMessageMedia(ctx: MediaDecisionContext, mediaIds: number[]): void {
    if (mediaIds.length === 0) return
    const policy = this.settings.resolve(ctx.accountId, ctx.chatId, ctx.chatKind).media
    const overrides = this.settings.getGlobal().retention
    const forced = ctx.selfDestructing && overrides.alwaysCaptureSelfDestructing
    for (const id of mediaIds) {
      const m = this.row(id)
      if (!m) continue
      if (IDENTITY_KINDS.has(m.kind) && overrides.alwaysKeepProfilePhotos) {
        // A "changed the group photo" message: the new icon is kept like any chat photo.
        this.handleIdentityPhoto(ctx.accountId, id, true)
        continue
      }
      const decision = forced ? 'download' : this.decide(m, ctx.messageKind, policy)
      const purgeAfter = forced ? null : this.retentionPurgeAfter(policy.retentionDays)
      if (m.state === 'stored') {
        // Already have the bytes (another message/chat). Extend retention if this chat keeps longer.
        if (decision === 'download') this.extendRetention(m, purgeAfter)
        if (m.verified === 0 && this.hasRef(id, ctx.accountId)) this.enqueue({ accountId: ctx.accountId, mediaId: id, priority: 1, verify: true })
        continue
      }
      if (decision === 'download') {
        this.db.prepare("UPDATE media SET state = 'queued', purge_after = ? WHERE id = ?").run(purgeAfter, id)
        if (this.hasRef(id, ctx.accountId)) this.enqueue({ accountId: ctx.accountId, mediaId: id, priority: forced ? 32 : 16 })
      } else if (m.state === 'pending') {
        this.db.prepare('UPDATE media SET state = ? WHERE id = ?').run(decision, id)
      }
    }
  }

  private decide(m: MediaRow, messageKind: string, policy: MediaPolicy): 'download' | 'skipped_policy' | 'too_large' {
    if (!policy.download) return 'skipped_policy'
    const parentKind = m.kind === 'thumbnail' ? messageKind : m.kind
    if (!isMediaKind(parentKind) || !policy.kinds.includes(parentKind)) return 'skipped_policy'
    if (m.kind === 'thumbnail') return 'download' // small; useful even when the main file is too large
    if (m.size && m.size > policy.maxSizeBytes) return 'too_large'
    return 'download'
  }

  private extendRetention(m: MediaRow, purgeAfter: number | null): void {
    if (m.purge_after === null) return
    if (purgeAfter === null || purgeAfter > m.purge_after) {
      this.db.prepare('UPDATE media SET purge_after = ? WHERE id = ?').run(purgeAfter, m.id)
    }
  }

  /** Profile and chat photos: always kept (when enabled), pinned forever. */
  handleIdentityPhoto(accountId: number, mediaId: number, important: boolean): void {
    if (!important || !this.settings.getGlobal().retention.alwaysKeepProfilePhotos) return
    const m = this.row(mediaId)
    if (!m) return
    this.db.prepare('UPDATE media SET pinned = 1, purge_after = NULL WHERE id = ?').run(mediaId)
    if (m.state === 'stored') {
      if (m.verified === 0 && this.hasRef(mediaId, accountId)) this.enqueue({ accountId, mediaId, priority: 1, verify: true })
      return
    }
    if (m.state === 'queued' && this.queued.has(mediaId)) return
    this.db.prepare("UPDATE media SET state = 'queued' WHERE id = ?").run(mediaId)
    if (this.hasRef(mediaId, accountId)) this.enqueue({ accountId, mediaId, priority: 2 })
  }

  /** Manually fetch media regardless of policy (works while it still exists on Telegram). */
  fetchNow(mediaId: number): boolean {
    const m = this.row(mediaId)
    if (!m || m.state === 'stored') return false
    const t = this.db.prepare('SELECT account_id, tg_file_id FROM media_tg WHERE media_id = ?').all(mediaId) as {
      account_id: number
      tg_file_id: number
    }[]
    const usable = t.find((r) => this.ops.has(r.account_id))
    if (!usable) return false
    this.db
      .prepare("UPDATE media SET state = 'queued', pinned = 1, purge_after = NULL, error = NULL, attempts = 0, retry_at = NULL WHERE id = ?")
      .run(mediaId)
    this.enqueue({ accountId: usable.account_id, mediaId, priority: 32 })
    return true
  }

  // ------------------------------------------------------------------ pinning

  pinForMessages(rowids: number[]): void {
    if (!rowids.length || !this.settings.getGlobal().retention.pinDeletedMessageMedia) return
    const st = this.db.prepare('UPDATE media SET pinned = 1, purge_after = NULL WHERE id IN (SELECT media_id FROM message_media WHERE message_rowid = ?)')
    for (const r of rowids) st.run(r)
  }

  pinForChat(accountId: number, chatId: number): void {
    if (!this.settings.getGlobal().retention.pinWipedChatMedia) return
    this.db
      .prepare(
        `UPDATE media SET pinned = 1, purge_after = NULL WHERE id IN (
           SELECT mm.media_id FROM message_media mm JOIN messages m ON m.id = mm.message_rowid WHERE m.account_id = ? AND m.chat_id = ?)`,
      )
      .run(accountId, chatId)
  }

  pinForUser(userId: number): void {
    if (!this.settings.getGlobal().retention.pinDeletedAccountMedia) return
    this.db
      .prepare(
        `UPDATE media SET pinned = 1, purge_after = NULL WHERE id IN (
           SELECT mm.media_id FROM message_media mm JOIN messages m ON m.id = mm.message_rowid WHERE m.sender_user_id = ?
           UNION SELECT photo_media_id FROM user_snapshots WHERE user_id = ? AND photo_media_id IS NOT NULL)`,
      )
      .run(userId, userId)
  }

  // -------------------------------------------------------------------- queue

  private enqueue(job: Job): void {
    if (this.queued.has(job.mediaId)) return
    this.queued.add(job.mediaId)
    this.queue.push(job)
    this.queue.sort((a, b) => b.priority - a.priority)
    this.pump()
  }

  private pump(): void {
    while (this.active < this.concurrency && this.queue.length) {
      // Background jobs (profile photos) may hold at most one slot, so a
      // flood-wait pause on them never blocks message media.
      const idx = this.activeLow >= 1 ? this.queue.findIndex((j) => j.priority > LOW_PRIORITY) : 0
      if (idx === -1) return
      const job = this.queue.splice(idx, 1)[0]!
      const low = job.priority <= LOW_PRIORITY
      this.active++
      if (low) this.activeLow++
      void this.run(job).finally(() => {
        this.active--
        if (low) this.activeLow--
        this.queued.delete(job.mediaId)
        this.pump()
        if (this.active === 0 && this.queue.length === 0) {
          for (const w of this.idleWaiters.splice(0)) w()
        }
      })
    }
  }

  /** Resolves when the queue is empty (tests, shutdown). */
  idle(): Promise<void> {
    if (this.active === 0 && this.queue.length === 0) return Promise.resolve()
    return new Promise((r) => this.idleWaiters.push(r))
  }

  private async run(job: Job): Promise<void> {
    const ops = this.ops.get(job.accountId)
    const m = this.row(job.mediaId)
    const ref = this.lookup(job.mediaId, job.accountId)
    if (!ops || !m || !ref) return
    if (job.verify ? m.state !== 'stored' || m.verified !== 0 : m.state === 'stored') return
    try {
      const got = await ops.download(ref, job.priority)
      if (!got) {
        if (job.verify && IDENTITY_KINDS.has(m.kind) && m.sha256 && m.ext) {
          // An avatar we can't re-check may be someone else's picture: initials beat a wrong face.
          await this.removeIfUnused(m.sha256, m.ext, job.mediaId)
          this.db.prepare("UPDATE media SET state = 'unavailable', sha256 = NULL, stored_at = NULL, verified = 2 WHERE id = ?").run(job.mediaId)
          this.log.info({ mediaId: job.mediaId }, 'dropped an old profile photo that could not be re-checked')
        } else if (job.verify) this.db.prepare('UPDATE media SET verified = 2 WHERE id = ?').run(job.mediaId)
        else this.db.prepare("UPDATE media SET state = 'unavailable' WHERE id = ?").run(job.mediaId)
        return
      }
      const ext = pickExt({ fileName: m.file_name, mime: m.mime, localPath: got.path })
      const stored = await this.store.putFile(got.path, ext)
      if (job.verify && m.sha256 && m.ext && !m.sha256.equals(stored.sha256)) {
        this.log.warn({ mediaId: job.mediaId, kind: m.kind }, 'replaced a wrongly downloaded media file with the correct one')
        await this.removeIfUnused(m.sha256, m.ext, job.mediaId)
      }
      this.db
        .prepare(
          "UPDATE media SET state = 'stored', sha256 = ?, size = ?, ext = ?, stored_at = ?, error = NULL, verified = 1, attempts = 0, retry_at = NULL WHERE id = ?",
        )
        .run(stored.sha256, stored.size, stored.ext, this.clock(), job.mediaId)
      await ops.deleteLocal(got.fileId).catch(() => {})
    } catch (e) {
      const msg = errMessage(e)
      if (SESSION_STOPPED.test(msg)) return // stays queued; resumed when the session runs again
      if (e instanceof StaleFileRefError) {
        // Not an error: no current reference yet. Try again later (a re-seen message or profile can give one).
        if (!job.verify) this.failForNow(m, 'pending', msg)
        this.log.debug({ mediaId: job.mediaId }, msg)
        return
      }
      if (job.verify) {
        this.db.prepare('UPDATE media SET verified = 2 WHERE id = ?').run(job.mediaId)
        this.log.debug({ mediaId: job.mediaId, err: msg }, 'could not re-check stored media')
        return
      }
      const unavailable = /not found|FILE_REFERENCE|can't be downloaded|400/i.test(msg)
      if (unavailable) this.db.prepare("UPDATE media SET state = 'unavailable', error = ?, retry_at = NULL WHERE id = ?").run(msg, job.mediaId)
      else this.failForNow(m, 'failed', msg)
      this.log.warn({ mediaId: job.mediaId, err: msg, attempt: m.attempts + 1, willRetry: !unavailable && m.attempts < RETRY_DELAYS_MS.length }, 'media download failed')
    }
  }

  /** Record a failed try and plan the next one, unless the retries are used up. */
  private failForNow(m: MediaRow, state: 'failed' | 'pending', error: string): void {
    const delay = RETRY_DELAYS_MS[m.attempts]
    this.db
      .prepare('UPDATE media SET state = ?, error = ?, attempts = attempts + 1, retry_at = ? WHERE id = ?')
      .run(state, error, delay === undefined ? null : this.clock() + delay, m.id)
  }

  /** Queue the downloads whose next try is due (for accounts whose session is running). Returns how many. */
  retryDue(): number {
    const rows = this.db
      .prepare(
        `SELECT m.id, t.account_id FROM media m JOIN media_tg t ON t.media_id = m.id
         WHERE m.retry_at IS NOT NULL AND m.retry_at <= ? AND m.state IN ('failed', 'pending') ORDER BY m.retry_at`,
      )
      .all(this.clock()) as { id: number; account_id: number }[]
    const done = new Set<number>()
    for (const r of rows) {
      if (done.has(r.id) || !this.ops.has(r.account_id)) continue
      done.add(r.id)
      this.db.prepare("UPDATE media SET state = 'queued', retry_at = NULL WHERE id = ?").run(r.id)
      this.enqueue({ accountId: r.account_id, mediaId: r.id, priority: 8 })
    }
    if (done.size) this.log.debug({ count: done.size }, 'retrying media downloads')
    return done.size
  }

  /**
   * Copy an imported file into the store for `mediaId`. Imports ignore media
   * policies (the bytes are kept), and the original file is never modified.
   * Returns 'copied', or 'exists' when the media already has its bytes.
   */
  async storeImported(mediaId: number, localPath: string): Promise<'copied' | 'exists'> {
    const m = this.row(mediaId)
    if (!m) throw new Error(`media ${mediaId} not found`)
    if (m.state === 'stored' && m.sha256 && m.ext && this.store.exists(m.sha256, m.ext)) {
      // Already downloaded live under a chat's retention: being in a backup means it is kept for good.
      if (m.purge_after !== null) this.db.prepare('UPDATE media SET purge_after = NULL WHERE id = ?').run(mediaId)
      return 'exists'
    }
    const ext = pickExt({ fileName: m.file_name, mime: m.mime, localPath })
    const stored = await this.store.putFile(localPath, ext)
    this.db
      .prepare(
        `UPDATE media SET state = 'stored', sha256 = ?, size = ?, ext = ?, stored_at = ?, error = NULL, verified = 1, purge_after = NULL
         WHERE id = ?`,
      )
      .run(stored.sha256, stored.size, stored.ext, this.clock(), mediaId)
    return 'copied'
  }

  /** Delete a stored file unless another stored media row uses the same bytes. */
  private async removeIfUnused(sha: Buffer, ext: string, exceptId: number): Promise<void> {
    const shared = this.db.prepare("SELECT count(*) AS c FROM media WHERE sha256 = ? AND id <> ? AND state = 'stored'").get(sha, exceptId) as { c: number }
    if (shared.c === 0) await this.store.remove(sha, ext)
  }

  // -------------------------------------------------------------------- sweep

  /** Delete bytes of expired, unpinned media. Metadata stays ("media not retained"). */
  async sweep(): Promise<number> {
    const rows = this.db
      .prepare("SELECT id, sha256, ext FROM media WHERE state = 'stored' AND pinned = 0 AND purge_after IS NOT NULL AND purge_after < ? LIMIT 1000")
      .all(this.clock()) as { id: number; sha256: Buffer; ext: string }[]
    let purged = 0
    for (const r of rows) {
      // Same bytes may back another media row that must be kept.
      const shared = this.db
        .prepare("SELECT count(*) AS c FROM media WHERE sha256 = ? AND id <> ? AND state = 'stored'")
        .get(r.sha256, r.id) as { c: number }
      if (shared.c === 0) await this.store.remove(r.sha256, r.ext)
      this.db.prepare("UPDATE media SET state = 'purged', stored_at = NULL WHERE id = ?").run(r.id)
      purged++
    }
    if (purged) this.log.info({ purged }, 'media retention sweep')
    return purged
  }

  startSweeper(intervalMs = 3_600_000): void {
    this.stopSweeper()
    this.sweepTimer = setInterval(() => void this.sweep().catch((e) => this.log.error(e, 'sweep failed')), intervalMs)
    this.sweepTimer.unref()
    this.retryTimer = setInterval(() => {
      try {
        this.retryDue()
      } catch (e) {
        this.log.error(e, 'media retry check failed')
      }
    }, RETRY_CHECK_MS)
    this.retryTimer.unref()
  }

  stopSweeper(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    if (this.retryTimer) clearInterval(this.retryTimer)
    this.sweepTimer = null
    this.retryTimer = null
  }

  /** See repairMedia. */
  repair(opts: { dryRun?: boolean } = {}): MediaRepairResult {
    return repairMedia(this.db, this.store, opts)
  }

  filePath(mediaId: number): { path: string; mime: string | null; fileName: string | null } | null {
    const m = this.row(mediaId)
    if (!m || m.state !== 'stored' || !m.sha256 || !m.ext) return null
    const file = this.store.pathFor(m.sha256, m.ext)
    const mime = mimeOf(file, m.ext, m.mime)
    // Exports often give no name: name it after what it is, with an extension the type agrees with.
    const ext = m.ext === 'bin' ? (extOfMime(mime) ?? 'bin') : m.ext
    return { path: file, mime, fileName: m.file_name ?? `${m.kind}-${mediaId}.${ext}` }
  }
}
