import type { ChatKind } from '@safetygram/shared'
import type { EventService } from '../alerts/events.ts'
import type { DB } from '../db/db.ts'
import type { MergeEngine } from '../ingest/merge.ts'
import type { Logger } from '../log.ts'
import type { MediaService } from '../media/service.ts'
import { errMessage, now, sleep } from '../util.ts'

/** What the detector needs to ask Telegram. */
export interface ChatProbe {
  /**
   * True only if Telegram confirms the chat has no messages at all
   * (no last message, and server history empty on repeated checks).
   */
  historyIsEmpty(chatId: number): Promise<boolean>
}

interface Bucket {
  deletedRowids: number[]
  lastMessageNull: boolean
  removedFromList: boolean
  timer: NodeJS.Timeout | null
}

export interface WipeDetectorOptions {
  /** How long to gather related signals before classifying (ms). */
  windowMs?: number
  clock?: () => number
  /** Pause between chats during offline reconcile (ms). */
  reconcileDelayMs?: number
}

const PERSONAL: ChatKind[] = ['private', 'secret', 'bot']

/**
 * Classifies tdlib signals per chat. A burst of permanent deletions plus "no
 * last message" / "removed from chat list" is verified against Telegram before
 * being reported as a whole-chat wipe; otherwise it is a normal deletion.
 */
export class WipeDetector {
  private buckets = new Map<number, Bucket>()
  private readonly windowMs: number
  private readonly clock: () => number
  private readonly reconcileDelayMs: number
  private pending = new Set<Promise<void>>()
  private readonly accountId: number
  private readonly db: DB
  private readonly merge: MergeEngine
  private readonly events: EventService
  private readonly media: MediaService
  private readonly probe: ChatProbe
  private readonly log: Logger

  constructor(
    accountId: number,
    db: DB,
    merge: MergeEngine,
    events: EventService,
    media: MediaService,
    probe: ChatProbe,
    log: Logger,
    opts: WipeDetectorOptions = {},
  ) {
    this.accountId = accountId
    this.db = db
    this.merge = merge
    this.events = events
    this.media = media
    this.probe = probe
    this.log = log
    this.windowMs = opts.windowMs ?? 5000
    this.clock = opts.clock ?? now
    this.reconcileDelayMs = opts.reconcileDelayMs ?? 1000
  }

  private bucket(chatId: number): Bucket {
    let b = this.buckets.get(chatId)
    if (!b) {
      b = { deletedRowids: [], lastMessageNull: false, removedFromList: false, timer: null }
      this.buckets.set(chatId, b)
    }
    if (b.timer) clearTimeout(b.timer)
    b.timer = setTimeout(() => this.track(this.evaluate(chatId)), this.windowMs)
    return b
  }

  private track(p: Promise<void>): void {
    this.pending.add(p)
    void p.finally(() => this.pending.delete(p))
  }

  /** Wait for in-flight evaluations (tests, shutdown). */
  async settle(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending])
  }

  /** Rowids the merge engine just marked deleted from a permanent deletion. */
  onDeleted(chatId: number, rowids: number[]): void {
    if (!rowids.length) return
    for (const r of rowids) this.bucket(chatId).deletedRowids.push(r)
  }

  onLastMessageNull(chatId: number): void {
    if (!this.isLogged(chatId)) return
    this.bucket(chatId).lastMessageNull = true
  }

  onRemovedFromMainList(chatId: number): void {
    if (!this.isLogged(chatId)) return
    this.bucket(chatId).removedFromList = true
  }

  private isLogged(chatId: number): boolean {
    return this.merge.chatCounts(this.accountId, chatId).total > 0
  }

  private async evaluate(chatId: number): Promise<void> {
    const b = this.buckets.get(chatId)
    this.buckets.delete(chatId)
    if (!b) return
    try {
      const counts = this.merge.chatCounts(this.accountId, chatId)
      if (counts.total === 0) return
      if ((b.lastMessageNull || b.removedFromList) && (await this.probe.historyIsEmpty(chatId))) {
        const marked = this.merge.markChatWiped(this.accountId, chatId, 'chat_wipe', this.clock())
        this.media.pinForChat(this.accountId, chatId)
        this.events.record({
          accountId: this.accountId,
          kind: 'chat_wiped',
          chatId,
          detail: { preserved: counts.total, deletedInBurst: b.deletedRowids.length + marked.length },
        })
        this.log.warn({ chatId, preserved: counts.total }, 'chat wipe detected')
        return
      }
      if (b.deletedRowids.length) {
        this.media.pinForMessages(b.deletedRowids)
        this.events.record({
          accountId: this.accountId,
          kind: 'messages_deleted',
          chatId,
          detail: { count: b.deletedRowids.length, preview: this.preview(b.deletedRowids), rowids: b.deletedRowids.slice(0, 200) },
        })
      }
    } catch (e) {
      this.log.error({ chatId, err: errMessage(e) }, 'wipe evaluation failed')
    }
  }

  private preview(rowids: number[]): string[] {
    const st = this.db.prepare('SELECT kind, text FROM messages WHERE id = ?')
    return rowids.slice(0, 3).map((id) => {
      const r = st.get(id) as { kind: string; text: string | null } | undefined
      const t = r?.text?.replace(/\s+/g, ' ').trim()
      return t ? (t.length > 80 ? t.slice(0, 77) + '…' : t) : `[${r?.kind ?? 'message'}]`
    })
  }

  /**
   * Offline backstop: check personal chats that still have live messages in
   * our log. An empty server history means it was wiped while we were down.
   */
  async reconcile(signal?: AbortSignal): Promise<number> {
    const rows = this.db
      .prepare(
        `SELECT c.chat_id, c.last_message_at, c.message_count FROM chats c
         WHERE c.account_id = ? AND c.kind IN (${PERSONAL.map(() => '?').join(',')})
           AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id = c.account_id AND m.chat_id = c.chat_id AND m.deleted_at IS NULL)
         ORDER BY c.last_message_at DESC`,
      )
      .all(this.accountId, ...PERSONAL) as { chat_id: number; last_message_at: number | null; message_count: number }[]
    let found = 0
    for (const r of rows) {
      if (signal?.aborted) break
      try {
        if (await this.probe.historyIsEmpty(r.chat_id)) {
          const counts = this.merge.chatCounts(this.accountId, r.chat_id)
          this.merge.markChatWiped(this.accountId, r.chat_id, 'chat_wipe_offline', this.clock())
          this.media.pinForChat(this.accountId, r.chat_id)
          this.events.record({
            accountId: this.accountId,
            kind: 'chat_wiped_offline',
            chatId: r.chat_id,
            detail: { preserved: counts.total, since: (r.last_message_at ?? 0) * 1000, until: this.clock() },
          })
          found++
        }
      } catch (e) {
        this.log.warn({ chatId: r.chat_id, err: errMessage(e) }, 'reconcile check failed')
      }
      if (this.reconcileDelayMs) await sleep(this.reconcileDelayMs)
    }
    return found
  }

  stop(): void {
    for (const b of this.buckets.values()) if (b.timer) clearTimeout(b.timer)
    this.buckets.clear()
  }
}
