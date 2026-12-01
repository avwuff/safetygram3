import type { ChatDeletePlanDTO } from '@safetygram/shared'
import { type DB, tx } from '../db/db.ts'
import { findUnreferencedMedia } from '../media/orphans.ts'
import type { MediaStore } from '../media/store.ts'
import type { SettingsStore } from '../settings.ts'
import { ConsolidateError } from './consolidate.ts'
import type { MergeEngine } from './merge.ts'

export interface ChatRef {
  accountId: number
  chatId: number
}

/** The messages of one chat, as a subquery taking (account_id, chat_id). */
const CHAT_ROWIDS = 'SELECT id FROM messages WHERE account_id = ? AND chat_id = ?'

/**
 * Of the media `ids`, the ones something outside chat `except` still uses:
 * a message elsewhere (any role), an earlier version of a message elsewhere,
 * a person's photo (now or in their history), another chat's photo (now or in
 * its history). Media is deduplicated by Telegram id, so one row can be shared
 * by several chats. Rows pointing at a message that no longer exists count as
 * uses (never guess in favour of deleting).
 *
 * Used for the preview; the deletion itself also checks against the shared
 * MEDIA_REFERENCES list (media/orphans.ts), so a reference only listed there
 * still keeps the media.
 */
export function mediaUsedElsewhere(db: DB, ids: Iterable<number>, except: ChatRef): Set<number> {
  const want = new Set(ids)
  const used = new Set<number>()
  if (!want.size) return used
  const { accountId, chatId } = except
  const add = (id: unknown) => {
    const n = Number(id)
    if (want.has(n)) used.add(n)
  }
  for (const r of db.prepare('SELECT photo_media_id AS id FROM users WHERE photo_media_id IS NOT NULL').iterate() as Iterable<{ id: number }>) add(r.id)
  for (const r of db.prepare('SELECT photo_media_id AS id FROM user_snapshots WHERE photo_media_id IS NOT NULL').iterate() as Iterable<{ id: number }>) add(r.id)
  for (const r of db
    .prepare('SELECT photo_media_id AS id FROM chats WHERE photo_media_id IS NOT NULL AND NOT (account_id = ? AND chat_id = ?)')
    .iterate(accountId, chatId) as Iterable<{ id: number }>)
    add(r.id)
  for (const r of db
    .prepare('SELECT photo_media_id AS id FROM chat_snapshots WHERE photo_media_id IS NOT NULL AND NOT (account_id = ? AND chat_id = ?)')
    .iterate(accountId, chatId) as Iterable<{ id: number }>)
    add(r.id)
  // Versions hold a JSON array of media ids; read every number in it, so a malformed value keeps files rather than losing them.
  for (const r of db
    .prepare(
      `SELECT v.media_json AS j FROM message_versions v LEFT JOIN messages m ON m.id = v.message_rowid
       WHERE v.media_json IS NOT NULL AND (m.id IS NULL OR m.account_id <> ? OR m.chat_id <> ?)`,
    )
    .iterate(accountId, chatId) as Iterable<{ j: string }>)
    for (const n of r.j.match(/\d+/g) ?? []) add(n)
  const inMessage = db.prepare(
    `SELECT 1 FROM message_media mm LEFT JOIN messages m ON m.id = mm.message_rowid
     WHERE mm.media_id = ? AND (m.id IS NULL OR m.account_id <> ? OR m.chat_id <> ?) LIMIT 1`,
  )
  for (const id of want) if (!used.has(id) && inMessage.get(id, accountId, chatId)) used.add(id)
  return used
}

interface Survey {
  chat: ChatRef
  messages: number
  /** Every media row the chat refers to. */
  media: Set<number>
  /** Those nothing else uses. */
  orphans: Set<number>
  /** Stored files only the orphans use: path parts and size. */
  files: { sha256: Buffer; ext: string; size: number }[]
}

/**
 * Permanently deletes a chat the user doesn't want archived: its messages and
 * everything hanging off them, its history, policy and merge records, and the
 * media nothing else uses (rows, then files once the deletion is committed).
 * People stay. Nothing is left behind to mark the chat as deleted, so if
 * Telegram or an import brings it back, it simply appears again as new.
 */
export class ChatDeleter {
  private readonly db: DB
  private readonly merge: MergeEngine
  private readonly settings: SettingsStore
  private readonly store: MediaStore

  constructor(db: DB, merge: MergeEngine, settings: SettingsStore, store: MediaStore) {
    this.db = db
    this.merge = merge
    this.settings = settings
    this.store = store
  }

  /** What deleting the chat would remove. */
  plan(accountId: number, chatId: number): ChatDeletePlanDTO & { chatId: number } {
    const s = this.survey(accountId, chatId)
    return {
      chatId: s.chat.chatId,
      messages: s.messages,
      media: s.media.size,
      mediaRemoved: s.orphans.size,
      bytesFreed: s.files.reduce((n, f) => n + f.size, 0),
      mediaKept: s.media.size - s.orphans.size,
    }
  }

  /** Delete the chat (in one transaction), then the files only it used. */
  async delete(accountId: number, chatId: number): Promise<ChatDeletePlanDTO & { chatId: number; filesRemoved: number }> {
    const s = tx(this.db, () => {
      const s = this.survey(accountId, chatId)
      const a = s.chat.accountId
      const c = s.chat.chatId
      const run = (sql: string) => this.db.prepare(sql).run(a, c)
      run(`DELETE FROM message_media WHERE message_rowid IN (${CHAT_ROWIDS})`)
      run(`DELETE FROM message_versions WHERE message_rowid IN (${CHAT_ROWIDS})`)
      run(`DELETE FROM message_sources WHERE message_rowid IN (${CHAT_ROWIDS})`)
      run('DELETE FROM messages WHERE account_id = ? AND chat_id = ?') // the search index follows (messages_fts_ad trigger)
      run('DELETE FROM events WHERE account_id = ? AND chat_id = ?')
      run('DELETE FROM chat_snapshots WHERE account_id = ? AND chat_id = ?')
      this.db.prepare('DELETE FROM chat_aliases WHERE account_id = ? AND (to_chat_id = ? OR from_chat_id = ?)').run(a, c, c)
      this.settings.setChatPolicy(a, c, null) // deletes the chat_policies row and the cached copy
      run('DELETE FROM chats WHERE account_id = ? AND chat_id = ?')
      // With the chat gone, the shared list of every media reference (MEDIA_REFERENCES) has the last word.
      const unused = new Set(findUnreferencedMedia(this.db, { ids: [...s.orphans], includeInProgress: true }).map((m) => m.id))
      for (const id of s.orphans) if (!unused.has(id)) s.orphans.delete(id)
      const delTg = this.db.prepare('DELETE FROM media_tg WHERE media_id = ?')
      const delMedia = this.db.prepare('DELETE FROM media WHERE id = ?')
      for (const id of s.orphans) {
        delTg.run(id)
        delMedia.run(id)
      }
      return s
    })
    this.merge.reloadAliases()
    // After the commit: a file goes only if no media row stores those bytes any more.
    const stillStored = this.db.prepare("SELECT 1 FROM media WHERE sha256 = ? AND state = 'stored' LIMIT 1")
    let filesRemoved = 0
    let bytesFreed = 0
    for (const f of s.files) {
      if (stillStored.get(f.sha256)) continue
      await this.store.remove(f.sha256, f.ext)
      filesRemoved++
      bytesFreed += f.size
    }
    return {
      chatId: s.chat.chatId,
      messages: s.messages,
      media: s.media.size,
      mediaRemoved: s.orphans.size,
      bytesFreed,
      mediaKept: s.media.size - s.orphans.size,
      filesRemoved,
    }
  }

  private survey(accountId: number, chatId: number): Survey {
    const c = this.merge.chatId(accountId, chatId)
    const chat = { accountId, chatId: c }
    const known = this.db.prepare('SELECT 1 FROM chats WHERE account_id = ? AND chat_id = ?').get(accountId, c)
    const messages = (this.db.prepare('SELECT count(*) AS n FROM messages WHERE account_id = ? AND chat_id = ?').get(accountId, c) as { n: number }).n
    if (!known && !messages) throw new ConsolidateError('Chat not found')

    const media = new Set<number>()
    for (const r of this.db.prepare(`SELECT DISTINCT media_id AS id FROM message_media WHERE message_rowid IN (${CHAT_ROWIDS})`).iterate(accountId, c) as Iterable<{
      id: number
    }>)
      media.add(r.id)
    for (const r of this.db
      .prepare(`SELECT media_json AS j FROM message_versions WHERE media_json IS NOT NULL AND message_rowid IN (${CHAT_ROWIDS})`)
      .iterate(accountId, c) as Iterable<{ j: string }>) {
      for (const n of r.j.match(/\d+/g) ?? []) media.add(Number(n))
    }
    for (const r of this.db
      .prepare(
        `SELECT photo_media_id AS id FROM chats WHERE account_id = ? AND chat_id = ? AND photo_media_id IS NOT NULL
         UNION SELECT photo_media_id FROM chat_snapshots WHERE account_id = ? AND chat_id = ? AND photo_media_id IS NOT NULL`,
      )
      .all(accountId, c, accountId, c) as { id: number }[])
      media.add(r.id)
    // Only ids that exist (a version's list may name a row already gone).
    const exists = this.db.prepare('SELECT id, state, sha256, ext, size FROM media WHERE id = ?')
    const rows = new Map<number, { id: number; state: string; sha256: Buffer | null; ext: string | null; size: number | null }>()
    for (const id of media) {
      const r = exists.get(id) as { id: number; state: string; sha256: Buffer | null; ext: string | null; size: number | null } | undefined
      if (r) rows.set(id, r)
      else media.delete(id)
    }

    const used = mediaUsedElsewhere(this.db, media, chat)
    const orphans = new Set([...media].filter((id) => !used.has(id)))

    // Files: the same bytes may be stored for another media row (dedup by sha256 across chats); those stay.
    const sameBytes = this.db.prepare("SELECT id FROM media WHERE sha256 = ? AND state = 'stored'")
    const files = new Map<string, { sha256: Buffer; ext: string; size: number }>()
    for (const id of orphans) {
      const r = rows.get(id)!
      if (r.state !== 'stored' || !r.sha256 || !r.ext) continue
      const key = `${r.sha256.toString('hex')}.${r.ext}`
      if (files.has(key)) continue
      const others = (sameBytes.all(r.sha256) as { id: number }[]).some((o) => !orphans.has(o.id))
      if (!others) files.set(key, { sha256: r.sha256, ext: r.ext, size: r.size ?? 0 })
    }
    return { chat, messages, media, orphans, files: [...files.values()] }
  }
}
