import type { ChatKind } from '@safetygram/shared'
import { combineMessageMedia } from '../media/repair.ts'
import type Database from 'better-sqlite3'
import { type DB, tx } from '../db/db.ts'
import { GONE_FROM_BACKUP } from './backup-gaps.ts'

/** deleted_how for a message a complete history download from Telegram didn't bring down. */
export const MISSING_FROM_HISTORY = 'missing_from_history'
import { hash16, isPlaceholderName, normalizeText, now, packJson, TD_CHANNEL_OFFSET, TD_SECRET_OFFSET } from '../util.ts'
import type { ChatRecord, MediaRef, MessageRecord, UserPatch, UserType } from './types.ts'

export interface UserObservation {
  userId: number
  isNew: boolean
  /** The account was seen as deleted for the first time. */
  becameDeleted: boolean
  nameChanged: { from: string; to: string } | null
  usernameChanged: { from: string | null; to: string | null } | null
}

export interface MessageResult {
  rowid: number
  inserted: boolean
  /** A new text version was recorded (edit, or older original from an import). */
  versionAdded: boolean
  /** Media linked by this call (new links only). */
  mediaIds: number[]
  /** The media row each of the record's refs resolved to (in order). */
  links: { mediaId: number; ref: MediaRef }[]
  /** The record's `deletedAt` newly marked the message deleted. */
  deletedNow?: boolean
  /** `rec.reattribute` corrected the sender or outgoing flag of an existing row. */
  reattributed?: boolean
}

export interface MediaRegistration {
  mediaId: number
  isNew: boolean
  state: string
}

interface SnapshotRow {
  observed_at: number
  user_type: string
  first_name: string | null
  last_name: string | null
  username: string | null
  phone: string | null
  bio: string | null
  photo_media_id: number | null
  hash: Buffer
}

export function guessChatKind(chatId: number): ChatKind {
  if (chatId > 0) return 'private'
  if (chatId <= TD_SECRET_OFFSET) return 'secret'
  if (chatId <= TD_CHANNEL_OFFSET) return 'supergroup'
  return 'basic_group'
}

export function messageFingerprint(chatId: number, date: number, sender: number | null | undefined, text: string | null, kind: string): Buffer {
  return hash16(`${chatId}|${date}|${sender ?? ''}|${normalizeText(text)}|${kind}`)
}

/** '' → null, undefined stays undefined ("unknown"). */
const blankToNull = (v: string | null | undefined): string | null | undefined => (v === undefined ? undefined : v || null)

const fullName = (first: string | null | undefined, last: string | null | undefined): string =>
  [first, last].filter((s) => s && s.trim()).join(' ').trim()

/**
 * The single write path for all chat data. Live tdlib updates and every
 * importer go through here, so deduplication, edit history, sticky deletion
 * flags and provenance are handled in exactly one place.
 */
export class MergeEngine {
  private readonly db: DB
  private readonly clock: () => number
  private stmts = new Map<string, Database.Statement>()

  constructor(db: DB, clock: () => number = now) {
    this.db = db
    this.clock = clock
  }

  private s(sql: string): Database.Statement {
    let st = this.stmts.get(sql)
    if (!st) {
      st = this.db.prepare(sql)
      this.stmts.set(sql, st)
    }
    return st
  }

  // ---------------------------------------------------------------- sources

  /** tdlib session that currently issues file ids for each account. */
  private readonly fileSessions = new Map<number, string>()

  /** Called when an account's tdlib client starts: file ids from now on belong to `sessionId`. */
  setFileSession(accountId: number, sessionId: string): void {
    this.fileSessions.set(accountId, sessionId)
  }

  liveSource(accountId: number): number {
    const row = this.s("SELECT id FROM sources WHERE account_id = ? AND kind = 'live'").get(accountId) as { id: number } | undefined
    if (row) return row.id
    return Number(
      this.s("INSERT INTO sources (account_id, kind, label, started_at, state) VALUES (?, 'live', 'Live session', ?, 'running')").run(
        accountId,
        this.clock(),
      ).lastInsertRowid,
    )
  }

  // ---------------------------------------------------------------- aliases

  /** Merged-away users and chats (see consolidate.ts), flattened: one lookup gives the final target. */
  private aliases: { users: Map<number, number>; chats: Map<string, number> } | null = null

  /** Forget the cached aliases (after a merge). */
  reloadAliases(): void {
    this.aliases = null
  }

  private al(): { users: Map<number, number>; chats: Map<string, number> } {
    if (!this.aliases) {
      const users = new Map<number, number>()
      for (const r of this.db.prepare('SELECT from_user_id, to_user_id FROM user_aliases').all() as { from_user_id: number; to_user_id: number }[])
        users.set(r.from_user_id, r.to_user_id)
      const chats = new Map<string, number>()
      for (const r of this.db.prepare('SELECT account_id, from_chat_id, to_chat_id FROM chat_aliases').all() as {
        account_id: number
        from_chat_id: number
        to_chat_id: number
      }[])
        chats.set(`${r.account_id}:${r.from_chat_id}`, r.to_chat_id)
      this.aliases = { users, chats }
    }
    return this.aliases
  }

  /** The user id that data about `userId` is kept under. */
  userId(userId: number): number {
    return this.al().users.get(userId) ?? userId
  }

  /** The chat id that data for `chatId` is kept under. */
  chatId(accountId: number, chatId: number): number {
    return this.al().chats.get(`${accountId}:${chatId}`) ?? chatId
  }

  private resolveRecord(accountId: number, rec: MessageRecord): MessageRecord {
    const a = this.al()
    if (a.users.size === 0 && a.chats.size === 0) return rec
    const chatId = this.chatId(accountId, rec.chatId)
    const senderUserId = rec.senderUserId ? this.userId(rec.senderUserId) : rec.senderUserId
    const senderChatId = rec.senderChatId ? this.chatId(accountId, rec.senderChatId) : rec.senderChatId
    const replyTo = rec.replyTo ? { ...rec.replyTo, chatId: this.chatId(accountId, rec.replyTo.chatId) } : rec.replyTo
    if (chatId === rec.chatId && senderUserId === rec.senderUserId && senderChatId === rec.senderChatId && replyTo?.chatId === rec.replyTo?.chatId)
      return rec
    return { ...rec, chatId, senderUserId, senderChatId, replyTo }
  }

  // ------------------------------------------------------------------ media

  registerMedia(accountId: number, ref: MediaRef): MediaRegistration {
    return tx(this.db, () => {
      let row = ref.tgUniqueId
        ? (this.s('SELECT id, state FROM media WHERE tg_unique_id = ?').get(ref.tgUniqueId) as { id: number; state: string } | undefined)
        : undefined
      let isNew = false
      if (!row) {
        const id = Number(
          this.s(
            `INSERT INTO media (tg_unique_id, kind, size, mime, file_name, width, height, duration, state)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          ).run(
            ref.tgUniqueId ?? null,
            ref.kind,
            ref.size || null,
            ref.mime || null,
            ref.fileName || null,
            ref.width || null,
            ref.height || null,
            ref.duration || null,
          ).lastInsertRowid,
        )
        row = { id, state: 'pending' }
        isNew = true
      } else {
        // Fill in metadata another source may lack.
        this.s(
          `UPDATE media SET size = coalesce(size, ?), mime = coalesce(mime, ?), file_name = coalesce(file_name, ?),
             width = coalesce(width, ?), height = coalesce(height, ?), duration = coalesce(duration, ?) WHERE id = ?`,
        ).run(ref.size || null, ref.mime || null, ref.fileName || null, ref.width || null, ref.height || null, ref.duration || null, row.id)
      }
      if (ref.tgFileId) {
        this.s(
          `INSERT INTO media_tg (media_id, account_id, tg_file_id, tg_remote_id, session_id) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET tg_file_id = excluded.tg_file_id, session_id = excluded.session_id,
             tg_remote_id = coalesce(excluded.tg_remote_id, tg_remote_id)`,
        ).run(row.id, accountId, ref.tgFileId, ref.tgRemoteId ?? null, this.fileSessions.get(accountId) ?? null)
      }
      return { mediaId: row.id, isNew, state: row.state }
    })
  }

  // ------------------------------------------------------------------ users

  /**
   * Record what a source says about a user. Fields left undefined keep their
   * previous values. A deleted account never erases the last known identity.
   */
  observeUser(
    accountId: number,
    sourceId: number,
    patch: UserPatch,
    observedAt: number = this.clock(),
    deletedHow = 'live_update',
  ): UserObservation {
    const merged = this.al().users.get(patch.userId)
    if (merged !== undefined) {
      // Merged into another person by the user: what a source says about the
      // old identity no longer applies to anyone.
      return { userId: merged, isNew: false, becameDeleted: false, nameChanged: null, usernameChanged: null }
    }
    return tx(this.db, () => {
      const result: UserObservation = { userId: patch.userId, isNew: false, becameDeleted: false, nameChanged: null, usernameChanged: null }
      const existing = this.s('SELECT * FROM users WHERE user_id = ?').get(patch.userId) as Record<string, unknown> | undefined
      if (!existing) {
        this.s('INSERT INTO users (user_id, first_seen_at, is_bot) VALUES (?, ?, ?)').run(
          patch.userId,
          observedAt,
          patch.userType === 'bot' ? 1 : 0,
        )
        result.isNew = true
      }
      if (patch.isContact !== undefined) {
        this.s('UPDATE users SET is_contact = ? WHERE user_id = ?').run(patch.isContact ? 1 : 0, patch.userId)
      }

      const prev = this.s(
        'SELECT * FROM user_snapshots WHERE user_id = ? AND account_id = ? AND observed_at <= ? ORDER BY observed_at DESC LIMIT 1',
      ).get(patch.userId, accountId, observedAt) as SnapshotRow | undefined

      // ---- deleted account
      if (patch.userType === 'deleted') {
        if (!prev || prev.user_type !== 'deleted') {
          this.insertSnapshot(patch.userId, accountId, observedAt, sourceId, {
            user_type: 'deleted',
            first_name: null,
            last_name: null,
            username: null,
            phone: null,
            bio: null,
            photo_media_id: null,
          })
        }
        const u = this.s('SELECT deleted_at FROM users WHERE user_id = ?').get(patch.userId) as { deleted_at: number | null }
        if (u.deleted_at === null) {
          this.s('UPDATE users SET deleted_at = ?, deleted_how = ? WHERE user_id = ?').run(observedAt, deletedHow, patch.userId)
          result.becameDeleted = true
        } else if (observedAt < u.deleted_at) {
          this.s('UPDATE users SET deleted_at = ? WHERE user_id = ?').run(observedAt, patch.userId)
        }
        return result
      }

      // ---- regular observation: overlay the patch on the last known identity
      const base =
        (this.s(
          "SELECT * FROM user_snapshots WHERE user_id = ? AND account_id = ? AND observed_at <= ? AND user_type <> 'deleted' ORDER BY observed_at DESC LIMIT 1",
        ).get(patch.userId, accountId, observedAt) as SnapshotRow | undefined) ?? null
      const placeholder = patch.firstName !== undefined && isPlaceholderName(patch.firstName, patch.lastName)
      const pick = <T>(v: T | undefined, b: T | null | undefined): T | null => (v === undefined ? (b ?? null) : v)
      let photoId: number | null | undefined
      if (patch.photo === null) photoId = null
      else if (patch.photo) photoId = this.registerMedia(accountId, patch.photo).mediaId
      const next = {
        user_type: patch.userType ?? (base?.user_type as UserType | undefined) ?? 'regular',
        first_name: placeholder ? (base?.first_name ?? null) : pick(patch.firstName, base?.first_name),
        last_name: placeholder ? (base?.last_name ?? null) : pick(patch.lastName, base?.last_name),
        username: pick(blankToNull(patch.username), base?.username),
        phone: pick(blankToNull(patch.phone), base?.phone),
        bio: pick(patch.bio, base?.bio),
        photo_media_id: pick(photoId, base?.photo_media_id),
      }
      const h = this.snapshotHash(next)
      if (!prev || !prev.hash.equals(h)) {
        this.insertSnapshot(patch.userId, accountId, observedAt, sourceId, next)
        if (base) {
          const from = fullName(base.first_name, base.last_name)
          const to = fullName(next.first_name, next.last_name)
          if (from && to && from !== to) result.nameChanged = { from, to }
          if ((base.username ?? null) !== (next.username ?? null)) {
            result.usernameChanged = { from: base.username ?? null, to: next.username ?? null }
          }
        }
      }
      // The users row mirrors the newest known identity across all sources.
      const cur = this.s('SELECT identity_at, first_name, last_name FROM users WHERE user_id = ?').get(patch.userId) as {
        identity_at: number | null
        first_name: string | null
        last_name: string | null
      }
      if (placeholder && !next.first_name && !next.last_name) {
        // "Deleted Account" from a source with no earlier name for them (another
        // account, an import): keep the name already known from elsewhere.
        next.first_name = cur.first_name
        next.last_name = cur.last_name
      }
      if (cur.identity_at === null || observedAt >= cur.identity_at) {
        this.s(
          `UPDATE users SET first_name = ?, last_name = ?, username = ?, phone = coalesce(?, phone), bio = ?, photo_media_id = coalesce(?, photo_media_id),
             is_bot = ?, identity_at = ? WHERE user_id = ?`,
        ).run(
          next.first_name,
          next.last_name,
          next.username,
          next.phone,
          next.bio,
          next.photo_media_id,
          next.user_type === 'bot' ? 1 : 0,
          observedAt,
          patch.userId,
        )
      }
      return result
    })
  }

  private snapshotHash(s: Omit<SnapshotRow, 'observed_at' | 'hash'>): Buffer {
    return hash16(JSON.stringify([s.user_type, s.first_name, s.last_name, s.username, s.phone, s.bio, s.photo_media_id]))
  }

  private insertSnapshot(
    userId: number,
    accountId: number,
    observedAt: number,
    sourceId: number,
    s: Omit<SnapshotRow, 'observed_at' | 'hash'>,
  ): void {
    let at = observedAt
    while (this.s('SELECT 1 FROM user_snapshots WHERE user_id = ? AND account_id = ? AND observed_at = ?').get(userId, accountId, at)) at++
    this.s(
      `INSERT INTO user_snapshots (user_id, account_id, observed_at, user_type, first_name, last_name, username, phone, bio, photo_media_id, hash, source_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(userId, accountId, at, s.user_type, s.first_name, s.last_name, s.username, s.phone, s.bio, s.photo_media_id, this.snapshotHash(s), sourceId)
  }

  touchUserActive(userId: number, atMs: number): void {
    userId = this.userId(userId)
    this.s('UPDATE users SET last_active_at = max(coalesce(last_active_at, 0), ?) WHERE user_id = ?').run(atMs, userId)
  }

  // ------------------------------------------------------------------ chats

  observeChat(accountId: number, sourceId: number, rec: ChatRecord, observedAt: number = this.clock()): { isNew: boolean } {
    const chatId = this.chatId(accountId, rec.chatId)
    const peerUserId = rec.peerUserId ? this.userId(rec.peerUserId) : rec.peerUserId
    if (chatId !== rec.chatId || peerUserId !== rec.peerUserId) {
      // Merged into another chat: keep that chat's own kind, title and photo.
      if (chatId !== rec.chatId) return { isNew: false }
      rec = { ...rec, peerUserId }
    }
    return tx(this.db, () => {
      const res = this.s(
        'INSERT INTO chats (account_id, chat_id, kind, peer_user_id, first_seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
      ).run(accountId, rec.chatId, rec.kind, rec.peerUserId ?? null, observedAt)
      const isNew = res.changes > 0
      if (!isNew) {
        this.s('UPDATE chats SET kind = ?, peer_user_id = coalesce(?, peer_user_id) WHERE account_id = ? AND chat_id = ?').run(
          rec.kind,
          rec.peerUserId ?? null,
          accountId,
          rec.chatId,
        )
      }
      const isPersonal = rec.kind === 'private' || rec.kind === 'secret' || rec.kind === 'bot'
      const title = rec.title && !(isPersonal && isPlaceholderName(rec.title, null)) ? rec.title : undefined
      let photoId: number | null | undefined
      if (rec.photo === null) photoId = null
      else if (rec.photo) photoId = this.registerMedia(accountId, rec.photo).mediaId

      // An older observation (from an import) must not overwrite a newer current title/photo.
      const stale = Boolean(
        this.s('SELECT 1 FROM chat_snapshots WHERE account_id = ? AND chat_id = ? AND observed_at > ? LIMIT 1').get(accountId, rec.chatId, observedAt),
      )
      if (title !== undefined && !stale) {
        this.s('UPDATE chats SET title = ? WHERE account_id = ? AND chat_id = ?').run(title, accountId, rec.chatId)
      }
      if (photoId !== undefined && photoId !== null && !stale) {
        this.s('UPDATE chats SET photo_media_id = ? WHERE account_id = ? AND chat_id = ?').run(photoId, accountId, rec.chatId)
      }
      // Title/photo history is only meaningful for groups and channels; personal
      // chats take their name from the user's own snapshots.
      if (!isPersonal && (title !== undefined || photoId !== undefined)) {
        const prev = this.s(
          'SELECT title, photo_media_id, hash FROM chat_snapshots WHERE account_id = ? AND chat_id = ? AND observed_at <= ? ORDER BY observed_at DESC LIMIT 1',
        ).get(accountId, rec.chatId, observedAt) as { title: string | null; photo_media_id: number | null; hash: Buffer } | undefined
        const nextTitle = title ?? prev?.title ?? null
        const nextPhoto = photoId === undefined ? (prev?.photo_media_id ?? null) : photoId
        const h = hash16(JSON.stringify([nextTitle, nextPhoto]))
        if (!prev || !prev.hash.equals(h)) {
          let at = observedAt
          while (this.s('SELECT 1 FROM chat_snapshots WHERE account_id = ? AND chat_id = ? AND observed_at = ?').get(accountId, rec.chatId, at))
            at++
          this.s(
            'INSERT INTO chat_snapshots (account_id, chat_id, observed_at, title, photo_media_id, hash, source_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
          ).run(accountId, rec.chatId, at, nextTitle, nextPhoto, h, sourceId)
        }
      }
      return { isNew }
    })
  }

  ensureChat(accountId: number, chatId: number): void {
    chatId = this.chatId(accountId, chatId)
    this.s('INSERT INTO chats (account_id, chat_id, kind, first_seen_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').run(
      accountId,
      chatId,
      guessChatKind(chatId),
      this.clock(),
    )
  }

  // --------------------------------------------------------------- messages

  upsertMessage(accountId: number, sourceId: number, rec: MessageRecord, observedAt: number = this.clock()): MessageResult {
    rec = this.resolveRecord(accountId, rec)
    return tx(this.db, () => {
      this.ensureChat(accountId, rec.chatId)
      const sender = rec.senderUserId ?? rec.senderChatId ?? null
      const fp = messageFingerprint(rec.chatId, rec.date, sender, rec.text, rec.kind)
      const existing = this.findExisting(accountId, rec, sender)
      const result: MessageResult = existing
        ? this.mergeInto(existing, sourceId, rec)
        : this.insertNew(accountId, sourceId, rec, fp, observedAt)
      this.s('INSERT OR IGNORE INTO message_sources (message_rowid, source_id) VALUES (?, ?)').run(result.rowid, sourceId)
      const used = new Set<number>()
      for (const ref of rec.media) {
        // Files without a Telegram unique id (exports, old backups) can't be matched
        // globally: reuse what the message already has in the same role/kind.
        const known = ref.tgUniqueId
          ? undefined
          : (
              this.s(
                `SELECT mm.media_id AS id FROM message_media mm JOIN media m ON m.id = mm.media_id
                 WHERE mm.message_rowid = ? AND mm.role = ? AND m.kind = ? ORDER BY mm.media_id`,
              ).all(result.rowid, ref.role, ref.kind) as { id: number }[]
            ).find((r) => !used.has(r.id))
        const mediaId = known ? known.id : this.registerMedia(accountId, ref).mediaId
        used.add(mediaId)
        result.links.push({ mediaId, ref })
        if (known) continue
        const link = this.s('INSERT OR IGNORE INTO message_media (message_rowid, media_id, role) VALUES (?, ?, ?)').run(result.rowid, mediaId, ref.role)
        if (link.changes > 0) result.mediaIds.push(mediaId)
      }
      if (rec.deletedAt) {
        result.deletedNow = this.markRowsDeleted(accountId, rec.chatId, [result.rowid], rec.deletedHow ?? 'imported', rec.deletedAt).length > 0
      }
      return result
    })
  }

  /**
   * Replace a stored message's content with `rec`'s, as if it had been
   * understood that way from the start (no edit is recorded): for a message
   * type that wasn't supported when it was saved, or one Telegram first sent
   * shortened. Its files are linked as usual.
   */
  reinterpret(accountId: number, sourceId: number, rec: MessageRecord): MessageResult | null {
    if (rec.messageId === null) return null
    rec = this.resolveRecord(accountId, rec) // the chat may have been merged into another
    return tx(this.db, () => {
      const row = this.s('SELECT id, text, sender_user_id, sender_chat_id, date FROM messages WHERE account_id = ? AND chat_id = ? AND message_id = ?').get(
        accountId,
        rec.chatId,
        rec.messageId,
      ) as { id: number; text: string | null; sender_user_id: number | null; sender_chat_id: number | null; date: number } | undefined
      if (!row) return null
      const sender = row.sender_user_id ?? row.sender_chat_id ?? null
      this.s(`UPDATE messages SET kind = ?, text = ?, extra_json = ?, raw = coalesce(?, raw), fingerprint = ? WHERE id = ?`).run(
        rec.kind,
        rec.text,
        rec.extra ? JSON.stringify(rec.extra) : null,
        packJson(rec.raw),
        messageFingerprint(rec.chatId, row.date, sender, rec.text, rec.kind),
        row.id,
      )
      this.s('UPDATE message_versions SET text = ? WHERE message_rowid = ? AND text IS ?').run(rec.text, row.id, row.text)
      // Searchable text: the new reading plus any text edited away earlier.
      this.s('UPDATE messages SET search_text = ? WHERE id = ?').run(this.searchText(row.id, rec.text), row.id)
      return this.upsertMessage(accountId, sourceId, { ...rec, date: row.date, versionless: true })
    })
  }

  /** Every distinct text a message has had, newest first (one per line), for search; `current` leads. */
  private searchText(rowid: number, current: string | null): string | null {
    const versions = this.s('SELECT text FROM message_versions WHERE message_rowid = ? ORDER BY version_at DESC').all(rowid) as { text: string | null }[]
    const distinct: string[] = []
    for (const t of [current, ...versions.map((v) => v.text)]) if (t && !distinct.includes(t)) distinct.push(t)
    return distinct.length ? distinct.join('\n') : null
  }

  private findExisting(accountId: number, rec: MessageRecord, sender: number | null): { id: number; message_id: number | null } | null {
    if (rec.messageId !== null) {
      const row = this.s('SELECT id, message_id FROM messages WHERE account_id = ? AND chat_id = ? AND message_id = ?').get(
        accountId,
        rec.chatId,
        rec.messageId,
      ) as { id: number; message_id: number | null } | undefined
      if (row) return row
    }
    // Fallback: content fingerprint, tolerating ±1 s timestamp rounding between sources.
    const fps = [rec.date - 1, rec.date, rec.date + 1].map((d) => messageFingerprint(rec.chatId, d, sender, rec.text, rec.kind))
    const row = this.s(
      `SELECT id, message_id FROM messages WHERE account_id = ? AND chat_id = ? AND fingerprint IN (?, ?, ?)
         AND (message_id IS NULL OR ? IS NULL) ORDER BY id LIMIT 1`,
    ).get(accountId, rec.chatId, fps[0], fps[1], fps[2], rec.messageId) as { id: number; message_id: number | null } | undefined
    return row ?? null
  }

  private insertNew(accountId: number, sourceId: number, rec: MessageRecord, fp: Buffer, observedAt: number): MessageResult {
    const info = this.s(
      `INSERT INTO messages (account_id, chat_id, message_id, date, sender_user_id, sender_chat_id, is_outgoing, kind, text, search_text,
         reply_to_chat_id, reply_to_message_id, media_album_id, forward_json, extra_json, raw, edited_at, fingerprint, first_source_id, observed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      accountId,
      rec.chatId,
      rec.messageId,
      rec.date,
      rec.senderUserId ?? null,
      rec.senderChatId ?? null,
      rec.isOutgoing ? 1 : 0,
      rec.kind,
      rec.text,
      rec.text,
      rec.replyTo?.chatId ?? null,
      rec.replyTo?.messageId ?? null,
      rec.albumId && rec.albumId !== '0' ? rec.albumId : null,
      rec.forward ? JSON.stringify(rec.forward) : null,
      rec.extra ? JSON.stringify(rec.extra) : null,
      packJson(rec.raw),
      rec.editDate || null,
      fp,
      sourceId,
      observedAt,
    )
    const rowid = Number(info.lastInsertRowid)
    this.s('INSERT INTO message_versions (message_rowid, version_at, text, source_id) VALUES (?, ?, ?, ?)').run(
      rowid,
      (rec.editDate || rec.date) * 1000,
      rec.text,
      sourceId,
    )
    this.s(
      `UPDATE chats SET message_count = message_count + 1, last_message_at = max(coalesce(last_message_at, 0), ?)
       WHERE account_id = ? AND chat_id = ?`,
    ).run(rec.date, accountId, rec.chatId)
    return { rowid, inserted: true, versionAdded: false, mediaIds: [], links: [] }
  }

  private mergeInto(existing: { id: number; message_id: number | null }, sourceId: number, rec: MessageRecord): MessageResult {
    const rowid = existing.id
    const reattributed = rec.reattribute ? this.reattribute(rowid, sourceId, rec) : false
    // Fill gaps only; never overwrite what is already known.
    this.s(
      `UPDATE messages SET
         message_id = coalesce(message_id, ?),
         sender_user_id = coalesce(sender_user_id, ?),
         sender_chat_id = coalesce(sender_chat_id, ?),
         reply_to_chat_id = coalesce(reply_to_chat_id, ?),
         reply_to_message_id = coalesce(reply_to_message_id, ?),
         media_album_id = coalesce(media_album_id, ?),
         forward_json = coalesce(forward_json, ?),
         extra_json = coalesce(extra_json, ?),
         raw = coalesce(raw, ?)
       WHERE id = ?`,
    ).run(
      rec.messageId,
      rec.senderUserId ?? null,
      rec.senderChatId ?? null,
      rec.replyTo?.chatId ?? null,
      rec.replyTo?.messageId ?? null,
      rec.albumId && rec.albumId !== '0' ? rec.albumId : null,
      rec.forward ? JSON.stringify(rec.forward) : null,
      rec.extra ? JSON.stringify(rec.extra) : null,
      packJson(rec.raw),
      rowid,
    )
    // A source without the text (media-only export entry, made-up service text) is not an edit.
    const versionAdded =
      rec.versionless || !normalizeText(rec.text)
      ? false
      : this.addVersion(rowid, sourceId, rec.text, rec.editDate ? rec.editDate * 1000 : rec.date * 1000, null)
    return { rowid, inserted: false, versionAdded, mediaIds: [], links: [], reattributed }
  }

  /**
   * Overwrite sender and outgoing flag with the record's, but only on a row no
   * other source has vouched for (any other source's attribution beats an
   * inferred one). Returns true when something changed.
   */
  private reattribute(rowid: number, sourceId: number, rec: MessageRecord): boolean {
    if (this.s('SELECT 1 FROM message_sources WHERE message_rowid = ? AND source_id <> ? LIMIT 1').get(rowid, sourceId)) return false
    const row = this.s('SELECT sender_user_id, sender_chat_id, is_outgoing, chat_id, date, text, kind FROM messages WHERE id = ?').get(rowid) as {
      sender_user_id: number | null
      sender_chat_id: number | null
      is_outgoing: number
      chat_id: number
      date: number
      text: string | null
      kind: string
    }
    const user = rec.senderUserId ?? null
    const chat = rec.senderChatId ?? null
    const out = rec.isOutgoing ? 1 : 0
    if (row.sender_user_id === user && row.sender_chat_id === chat && row.is_outgoing === out) return false
    this.s('UPDATE messages SET sender_user_id = ?, sender_chat_id = ?, is_outgoing = ?, fingerprint = ? WHERE id = ?').run(
      user,
      chat,
      out,
      messageFingerprint(row.chat_id, row.date, user ?? chat, row.text, row.kind),
      rowid,
    )
    return true
  }

  /**
   * Move the messages only `sourceId` knows from one chat to another (an import
   * that now places a chat differently than an earlier run of it did). A row
   * whose message id is already taken in the target is dropped instead: the
   * same import re-applies it there. An emptied chat is removed.
   */
  relocateSourceMessages(
    accountId: number,
    sourceId: number,
    fromChatId: number,
    toChatId: number,
    messageIds?: number[],
  ): { moved: number; dropped: number } {
    fromChatId = this.chatId(accountId, fromChatId)
    toChatId = this.chatId(accountId, toChatId)
    if (fromChatId === toChatId) return { moved: 0, dropped: 0 }
    return tx(this.db, () => {
      let rows = this.s(
        `SELECT m.id, m.message_id, m.date, m.sender_user_id, m.sender_chat_id, m.text, m.kind FROM messages m
         WHERE m.account_id = ? AND m.chat_id = ?
           AND EXISTS (SELECT 1 FROM message_sources s WHERE s.message_rowid = m.id AND s.source_id = ?)
           AND NOT EXISTS (SELECT 1 FROM message_sources s WHERE s.message_rowid = m.id AND s.source_id <> ?)`,
      ).all(accountId, fromChatId, sourceId, sourceId) as {
        id: number
        message_id: number | null
        date: number
        sender_user_id: number | null
        sender_chat_id: number | null
        text: string | null
        kind: string
      }[]
      const only = messageIds ? new Set(messageIds) : null
      if (only) rows = rows.filter((r) => r.message_id !== null && only.has(r.message_id))
      if (rows.length === 0) return { moved: 0, dropped: 0 }
      this.ensureChat(accountId, toChatId)
      const taken = this.s('SELECT id FROM messages WHERE account_id = ? AND chat_id = ? AND message_id = ?')
      let moved = 0
      let dropped = 0
      for (const r of rows) {
        const twin = r.message_id === null ? undefined : (taken.get(accountId, toChatId, r.message_id) as { id: number } | undefined)
        if (twin) {
          combineMessageMedia(this.db, twin.id, r.id) // the copy there gets this one's files
          this.s('DELETE FROM message_versions WHERE message_rowid = ?').run(r.id)
          this.s('DELETE FROM message_media WHERE message_rowid = ?').run(r.id)
          this.s('DELETE FROM message_sources WHERE message_rowid = ?').run(r.id)
          this.s('DELETE FROM messages WHERE id = ?').run(r.id)
          dropped++
          continue
        }
        this.s(
          `UPDATE messages SET chat_id = ?, fingerprint = ?,
             reply_to_chat_id = CASE WHEN reply_to_chat_id = ? THEN ? ELSE reply_to_chat_id END
           WHERE id = ?`,
        ).run(toChatId, messageFingerprint(toChatId, r.date, r.sender_user_id ?? r.sender_chat_id, r.text, r.kind), fromChatId, toChatId, r.id)
        moved++
      }
      const recount = this.s(
        `UPDATE chats SET
           message_count = (SELECT count(*) FROM messages m WHERE m.account_id = chats.account_id AND m.chat_id = chats.chat_id),
           deleted_count = (SELECT count(*) FROM messages m WHERE m.account_id = chats.account_id AND m.chat_id = chats.chat_id AND m.deleted_at IS NOT NULL),
           last_message_at = (SELECT max(m.date) FROM messages m WHERE m.account_id = chats.account_id AND m.chat_id = chats.chat_id)
         WHERE account_id = ? AND chat_id = ?`,
      )
      recount.run(accountId, fromChatId)
      recount.run(accountId, toChatId)
      if (!this.s('SELECT 1 FROM messages WHERE account_id = ? AND chat_id = ? LIMIT 1').get(accountId, fromChatId)) {
        this.s('DELETE FROM chat_snapshots WHERE account_id = ? AND chat_id = ?').run(accountId, fromChatId)
        this.s('DELETE FROM chat_policies WHERE account_id = ? AND chat_id = ?').run(accountId, fromChatId)
        this.s('DELETE FROM chats WHERE account_id = ? AND chat_id = ?').run(accountId, fromChatId)
      }
      return { moved, dropped }
    })
  }

  /**
   * Record a text version if it is new for this message. Returns true when a
   * version was added. `versionAt` is unix ms.
   */
  addVersion(rowid: number, sourceId: number, text: string | null, versionAt: number, raw: unknown, mediaIds?: number[]): boolean {
    const versions = this.s('SELECT version_at, text FROM message_versions WHERE message_rowid = ? ORDER BY version_at').all(rowid) as {
      version_at: number
      text: string | null
    }[]
    const norm = normalizeText(text)
    // Same text: not new, unless the files changed.
    if (!mediaIds && versions.some((v) => normalizeText(v.text) === norm)) return false
    let at = versionAt
    while (versions.some((v) => v.version_at === at)) at++
    this.s('INSERT INTO message_versions (message_rowid, version_at, text, raw, source_id, media_json) VALUES (?, ?, ?, ?, ?, ?)').run(
      rowid,
      at,
      text,
      packJson(raw),
      sourceId,
      mediaIds ? JSON.stringify(mediaIds) : null,
    )
    versions.push({ version_at: at, text })
    versions.sort((a, b) => a.version_at - b.version_at)
    const latest = versions[versions.length - 1]!
    const distinct: string[] = []
    for (const v of [...versions].reverse()) {
      if (v.text && !distinct.includes(v.text)) distinct.push(v.text)
    }
    this.s('UPDATE messages SET text = ?, search_text = ?, edit_count = ?, edited_at = ? WHERE id = ?').run(
      latest.text,
      distinct.length ? distinct.join('\n') : null,
      versions.length - 1,
      versions.length > 1 ? Math.floor(latest.version_at / 1000) : null,
      rowid,
    )
    return true
  }

  /** Apply a live edit (new content for an existing message). */
  applyEdit(accountId: number, sourceId: number, rec: MessageRecord): MessageResult | null {
    if (rec.messageId === null) return null
    rec = this.resolveRecord(accountId, rec)
    return tx(this.db, () => {
      const row = this.s('SELECT id FROM messages WHERE account_id = ? AND chat_id = ? AND message_id = ?').get(
        accountId,
        rec.chatId,
        rec.messageId,
      ) as { id: number } | undefined
      if (!row) return null
      const versionAt = rec.editDate ? rec.editDate * 1000 : this.clock()
      const refs = rec.media.map((ref) => ({ ref, mediaId: this.registerMedia(accountId, ref).mediaId }))
      // The edit replaced the files (not just the caption): keep the old ones with the version that showed them.
      const mains = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b)
      const had = mains(
        (this.s("SELECT media_id AS id FROM message_media WHERE message_rowid = ? AND role = 'main'").all(row.id) as { id: number }[]).map((r) => r.id),
      )
      const now = mains(refs.filter((r) => r.ref.role === 'main').map((r) => r.mediaId))
      const replaced = had.length > 0 && now.length > 0 && JSON.stringify(had) !== JSON.stringify(now)
      if (replaced) {
        // Every version so far that didn't say otherwise showed these.
        this.s('UPDATE message_versions SET media_json = ? WHERE message_rowid = ? AND media_json IS NULL').run(JSON.stringify(had), row.id)
        const keep = new Set(now)
        for (const role of ['main', 'thumbnail', 'cover']) {
          const old = (this.s('SELECT media_id AS id FROM message_media WHERE message_rowid = ? AND role = ?').all(row.id, role) as { id: number }[]).filter(
            (r) => !keep.has(r.id),
          )
          for (const o of old) {
            this.s("INSERT OR IGNORE INTO message_media (message_rowid, media_id, role) VALUES (?, ?, 'previous')").run(row.id, o.id)
            this.s('DELETE FROM message_media WHERE message_rowid = ? AND media_id = ? AND role = ?').run(row.id, o.id, role)
          }
        }
      }
      const versionAdded = this.addVersion(row.id, sourceId, rec.text, versionAt, rec.raw, replaced ? now : undefined)
      const mediaIds: number[] = []
      for (const { ref, mediaId } of refs) {
        if (this.s('INSERT OR IGNORE INTO message_media (message_rowid, media_id, role) VALUES (?, ?, ?)').run(row.id, mediaId, ref.role).changes)
          mediaIds.push(mediaId)
      }
      return { rowid: row.id, inserted: false, versionAdded, mediaIds, links: [] }
    })
  }

  /** Note an edit timestamp (updateMessageEdited arrives separately from the content). */
  noteEditDate(accountId: number, chatId: number, messageId: number, editDate: number): void {
    chatId = this.chatId(accountId, chatId)
    this.s('UPDATE messages SET edited_at = max(coalesce(edited_at, 0), ?) WHERE account_id = ? AND chat_id = ? AND message_id = ?').run(
      editDate,
      accountId,
      chatId,
      messageId,
    )
  }

  // -------------------------------------------------------------- deletions

  /** Mark messages deleted by tdlib id. Returns the rowids newly marked. */
  markDeleted(accountId: number, chatId: number, messageIds: number[], how: string, at: number = this.clock()): number[] {
    if (messageIds.length === 0) return []
    chatId = this.chatId(accountId, chatId)
    return tx(this.db, () => {
      const rowids: number[] = []
      const find = this.s('SELECT id FROM messages WHERE account_id = ? AND chat_id = ? AND message_id = ?')
      for (const id of messageIds) {
        const row = find.get(accountId, chatId, id) as { id: number } | undefined
        if (row) rowids.push(row.id)
      }
      return this.markRowsDeleted(accountId, chatId, rowids, how, at)
    })
  }

  /**
   * Telegram has these messages now (a history download brought them down),
   * so they are not deleted, whatever said so before. Records when they were
   * seen (`at`, unix seconds). Returns how many lost their "deleted" mark.
   */
  confirmPresent(accountId: number, chatId: number, rowids: number[], at: number): number {
    if (!rowids.length) return 0
    chatId = this.chatId(accountId, chatId)
    return tx(this.db, () => {
      const seen = this.s('UPDATE messages SET present_at = max(coalesce(present_at, 0), ?) WHERE id = ?')
      const clear = this.s('UPDATE messages SET deleted_at = NULL, deleted_how = NULL WHERE id = ? AND deleted_at IS NOT NULL')
      let cleared = 0
      for (const id of rowids) {
        seen.run(at, id)
        cleared += clear.run(id).changes
      }
      if (cleared) this.s('UPDATE chats SET deleted_count = max(0, deleted_count - ?) WHERE account_id = ? AND chat_id = ?').run(cleared, accountId, chatId)
      return cleared
    })
  }

  /**
   * After a complete history download of a chat: the messages it should have
   * brought down but didn't are deleted. Only messages with a Telegram id,
   * dated from the oldest message the download got (older ones may just be
   * hidden, e.g. history hidden from new members) to when it started.
   * `present` holds the rowids the download brought down. Returns the rowids
   * newly marked.
   */
  markMissingFromHistory(accountId: number, chatId: number, present: Set<number>, fromDate: number, toDate: number, at: number = this.clock()): number[] {
    chatId = this.chatId(accountId, chatId)
    return tx(this.db, () => {
      const rows = this.s(
        'SELECT id FROM messages WHERE account_id = ? AND chat_id = ? AND message_id IS NOT NULL AND deleted_at IS NULL AND date >= ? AND date < ?',
      ).all(accountId, chatId, fromDate, toDate) as { id: number }[]
      const missing = rows.map((r) => r.id).filter((id) => !present.has(id))
      return this.markRowsDeleted(accountId, chatId, missing, MISSING_FROM_HISTORY, at)
    })
  }

  private markRowsDeleted(accountId: number, chatId: number, rowids: number[], how: string, at: number): number[] {
    const marked: number[] = []
    const mark = this.s('UPDATE messages SET deleted_at = ?, deleted_how = ? WHERE id = ? AND deleted_at IS NULL')
    const earlier = this.s('UPDATE messages SET deleted_at = ? WHERE id = ? AND deleted_at > ?')
    // Seen deleted for real: replaces "missing from a later backup", which a re-check could undo.
    const confirmed = this.s(`UPDATE messages SET deleted_how = ? WHERE id = ? AND deleted_how = '${GONE_FROM_BACKUP}'`)
    for (const id of rowids) {
      if (mark.run(at, how, id).changes > 0) marked.push(id)
      else {
        earlier.run(at, id, at) // sticky: keep the earliest known deletion time
        if (how !== GONE_FROM_BACKUP) confirmed.run(how, id)
      }
    }
    if (marked.length) {
      this.s('UPDATE chats SET deleted_count = deleted_count + ? WHERE account_id = ? AND chat_id = ?').run(marked.length, accountId, chatId)
    }
    return marked
  }

  /** A whole chat was wiped: mark every remaining message deleted. */
  markChatWiped(accountId: number, chatId: number, how: string, at: number = this.clock()): number[] {
    chatId = this.chatId(accountId, chatId)
    return tx(this.db, () => {
      const rows = this.s('SELECT id FROM messages WHERE account_id = ? AND chat_id = ? AND deleted_at IS NULL').all(accountId, chatId) as {
        id: number
      }[]
      const marked = this.markRowsDeleted(
        accountId,
        chatId,
        rows.map((r) => r.id),
        how,
        at,
      )
      this.s('UPDATE chats SET wiped_at = ? WHERE account_id = ? AND chat_id = ?').run(at, accountId, chatId)
      return marked
    })
  }

  /** Counts of logged messages in a chat (used by the wipe detector). */
  chatCounts(accountId: number, chatId: number): { total: number; alive: number } {
    chatId = this.chatId(accountId, chatId)
    const row = this.s(
      'SELECT count(*) AS total, sum(deleted_at IS NULL) AS alive FROM messages WHERE account_id = ? AND chat_id = ?',
    ).get(accountId, chatId) as { total: number; alive: number | null }
    return { total: row.total, alive: row.alive ?? 0 }
  }
}

