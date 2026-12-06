import type {
  ChatDTO,
  ChatKind,
  ForwardDTO,
  IdentityDTO,
  MediaBrowseDTO,
  MediaDTO,
  MediaType,
  MediaState,
  ChatInfoDTO,
  MessageDTO,
  MessagePage,
  MessageVersionDTO,
  PeopleSort,
  SearchResult,
  StatsDTO,
  UserDetailDTO,
  UserSnapshotDTO,
} from '@safetygram/shared'
import type { DB } from '../db/db.ts'
import { type Directory, identityFromRow } from '../directory.ts'
import type { SettingsStore } from '../settings.ts'
import { EARLIEST_DATE } from './stats.ts'

interface MessageRow {
  id: number
  account_id: number
  chat_id: number
  message_id: number | null
  date: number
  sender_user_id: number | null
  sender_chat_id: number | null
  is_outgoing: number
  kind: string
  text: string | null
  reply_to_chat_id: number | null
  reply_to_message_id: number | null
  media_album_id: string | null
  forward_json: string | null
  extra_json: string | null
  edit_count: number
  deleted_at: number | null
  deleted_how: string | null
}

const MESSAGE_COLS = `m.id, m.account_id, m.chat_id, m.message_id, m.date, m.sender_user_id, m.sender_chat_id, m.is_outgoing, m.kind, m.text,
  m.reply_to_chat_id, m.reply_to_message_id, m.media_album_id, m.forward_json, m.extra_json, m.edit_count, m.deleted_at, m.deleted_how`

/** Snippet highlight markers (private-use code points; the UI renders them as <mark>). */
export const HL_START = ''
export const HL_END = ''

export function parseCursor(c: string | undefined): [number, number] | null {
  if (!c) return null
  const m = /^(-?\d+):(\d+)$/.exec(c)
  return m ? [Number(m[1]), Number(m[2])] : null
}
const cursorOf = (a: number, b: number) => `${a}:${b}`

/** Message kinds the Media page shows (see the messages_visual index). */
const VISUAL_KINDS = ['photo', 'video', 'video_note', 'animation'] as const
const MEDIA_TYPE_KINDS: Record<MediaType, string[]> = { photo: ['photo'], video: ['video', 'video_note'], gif: ['animation'] }

/** Service message types announcing a new or removed group photo (tdlib names, then Telegram export actions). */
const PHOTO_SET_TYPES = ['messageChatChangePhoto', 'edit_group_photo']
const PHOTO_CHANGE_TYPES = [...PHOTO_SET_TYPES, 'messageChatDeletePhoto', 'delete_group_photo']

/** Read-side queries backing the HTTP API. */

/**
 * SQL matching the person in `col` by any name we have seen for them: current,
 * custom, or from their name history. Bind `like` once per placeholder (PERSON_NAME_PARAMS).
 */
const PERSON_NAME_MATCH = (col: string) => `EXISTS (SELECT 1 FROM users pu WHERE pu.user_id = ${col}
  AND (coalesce(pu.first_name, '') || ' ' || coalesce(pu.last_name, '') LIKE ? OR pu.username LIKE ? OR pu.custom_name LIKE ?
    OR EXISTS (SELECT 1 FROM user_snapshots ps WHERE ps.user_id = pu.user_id
      AND (coalesce(ps.first_name, '') || ' ' || coalesce(ps.last_name, '') LIKE ? OR ps.username LIKE ?))))`
const PERSON_NAME_PARAMS = 5

const SORT_NAME = "lower(trim(coalesce(nullif(u.custom_name, ''), coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, ''))))"

/** ORDER BY for each People sort (ids break ties). */
const PEOPLE_ORDER: Record<PeopleSort, string> = {
  active: 'coalesce(u.last_active_at, 0) DESC',
  deleted: 'u.deleted_at DESC',
  messages_desc: 'message_count DESC',
  messages_asc: 'message_count ASC',
  merged: 'merged_count DESC, message_count DESC',
  name: `${SORT_NAME} = '', ${SORT_NAME}`,
}

export class Queries {
  private readonly db: DB
  private readonly dir: Directory
  private readonly settings: SettingsStore

  constructor(db: DB, dir: Directory, settings: SettingsStore) {
    this.db = db
    this.dir = dir
    this.settings = settings
  }

  // -------------------------------------------------------------- messages

  private mediaFor(rowids: number[]): Map<number, MediaDTO[]> {
    const out = new Map<number, MediaDTO[]>()
    if (!rowids.length) return out
    const rows = this.db
      .prepare(
        `SELECT mm.message_rowid, mm.role, md.id, md.kind, md.state, md.mime, md.size, md.width, md.height, md.duration, md.file_name, md.tg_unique_id
         FROM message_media mm JOIN media md ON md.id = mm.media_id
         WHERE mm.message_rowid IN (SELECT value FROM json_each(?)) AND mm.role <> 'previous' -- replaced by an edit: shown in its history
         ORDER BY mm.message_rowid, md.state = 'stored' DESC, mm.media_id`, // one with a file first: it is the one shown
      )
      .all(JSON.stringify(rowids)) as {
      message_rowid: number
      role: MediaDTO['role']
      id: number
      kind: string
      state: MediaState
      mime: string | null
      size: number | null
      width: number | null
      height: number | null
      duration: number | null
      file_name: string | null
      tg_unique_id: string | null
    }[]
    for (const r of rows) {
      const list = out.get(r.message_rowid) ?? []
      list.push({
        id: r.id,
        role: r.role,
        kind: r.kind,
        state: r.state,
        mime: r.mime,
        size: r.size,
        width: r.width,
        height: r.height,
        duration: r.duration,
        fileName: r.file_name,
        url: r.state === 'stored' ? `/media/${r.id}` : null,
        ref: r.tg_unique_id,
      })
      out.set(r.message_rowid, list)
    }
    return out
  }

  toMessages(rows: MessageRow[]): MessageDTO[] {
    const media = this.mediaFor(rows.map((r) => r.id))
    const people = this.dir.identities(rows.flatMap((r) => (r.sender_user_id ? [r.sender_user_id] : [])))
    const forwardUsers = this.dir.identities(
      rows.flatMap((r) => {
        const f = r.forward_json ? (JSON.parse(r.forward_json) as ForwardDTO) : null
        return f?.userId ? [f.userId] : []
      }),
    )
    return rows.map((r) => {
      let forward = r.forward_json ? (JSON.parse(r.forward_json) as ForwardDTO) : null
      if (forward && !forward.name) {
        if (forward.userId) forward = { ...forward, name: forwardUsers.get(forward.userId)?.displayName ?? null }
        else if (forward.chatId) forward = { ...forward, name: this.dir.anyChatTitle(forward.chatId) }
      }
      return {
        rowid: r.id,
        accountId: r.account_id,
        chatId: r.chat_id,
        messageId: r.message_id,
        date: r.date,
        sender: r.sender_user_id ? (people.get(r.sender_user_id) ?? null) : null,
        senderChatId: r.sender_chat_id,
        senderChatTitle: r.sender_chat_id ? this.dir.anyChatTitle(r.sender_chat_id) : null,
        isOutgoing: r.is_outgoing === 1,
        kind: r.kind,
        text: r.text,
        replyTo: r.reply_to_message_id ? { chatId: r.reply_to_chat_id ?? r.chat_id, messageId: r.reply_to_message_id } : null,
        albumId: r.media_album_id,
        forward,
        editCount: r.edit_count,
        deletedAt: r.deleted_at,
        deletedHow: r.deleted_how,
        media: media.get(r.id) ?? [],
        extra: r.extra_json ? (JSON.parse(r.extra_json) as Record<string, unknown>) : null,
      }
    })
  }

  /**
   * One page of a chat timeline, oldest first. `before`/`after` are cursors
   * ("date:rowid"); `around` is a unix-seconds date to jump to; `sender`
   * keeps only the messages that person sent.
   */
  messagePage(
    accountId: number,
    chatId: number,
    opts: { before?: string; after?: string; around?: number; start?: boolean; sender?: number; limit?: number },
  ): MessagePage {
    const limit = Math.min(Math.max(opts.limit ?? 60, 1), 200)
    const bySender = opts.sender !== undefined ? 'AND m.sender_user_id = ?' : ''
    const who = opts.sender !== undefined ? [opts.sender] : []
    const older = (cur: [number, number] | null, n: number) =>
      (
        this.db
          .prepare(
            `SELECT ${MESSAGE_COLS} FROM messages m WHERE m.account_id = ? AND m.chat_id = ? ${bySender} ${cur ? 'AND (m.date, m.id) < (?, ?)' : ''}
             ORDER BY m.date DESC, m.id DESC LIMIT ?`,
          )
          .all(...[accountId, chatId, ...who, ...(cur ?? []), n]) as MessageRow[]
      ).reverse()
    const newer = (cur: [number, number], n: number) =>
      this.db
        .prepare(
          `SELECT ${MESSAGE_COLS} FROM messages m WHERE m.account_id = ? AND m.chat_id = ? ${bySender} AND (m.date, m.id) > (?, ?)
           ORDER BY m.date ASC, m.id ASC LIMIT ?`,
        )
        .all(accountId, chatId, ...who, cur[0], cur[1], n) as MessageRow[]

    let rows: MessageRow[]
    let hasOlder: boolean
    let hasNewer: boolean
    if (opts.after) {
      const cur = parseCursor(opts.after)!
      rows = newer(cur, limit + 1)
      hasNewer = rows.length > limit
      rows = rows.slice(0, limit)
      hasOlder = true
    } else if (opts.start) {
      // The very first messages of the chat.
      rows = newer([Number.MIN_SAFE_INTEGER, 0], limit + 1)
      hasNewer = rows.length > limit
      rows = rows.slice(0, limit)
      hasOlder = false
    } else if (opts.around !== undefined) {
      const half = Math.floor(limit / 2)
      const a = older([opts.around, Number.MAX_SAFE_INTEGER], half + 1)
      const b = newer([opts.around, Number.MAX_SAFE_INTEGER], half + 1)
      hasOlder = a.length > half
      hasNewer = b.length > half
      rows = [...a.slice(-half), ...b.slice(0, half)]
    } else {
      const cur = parseCursor(opts.before)
      rows = older(cur, limit + 1)
      hasOlder = rows.length > limit
      rows = rows.slice(-limit)
      hasNewer = Boolean(cur)
    }
    const first = rows[0]
    const last = rows[rows.length - 1]
    return {
      messages: this.toMessages(rows),
      older: hasOlder && first ? cursorOf(first.date, first.id) : null,
      newer: hasNewer && last ? cursorOf(last.date, last.id) : null,
    }
  }

  messageVersions(rowid: number): MessageVersionDTO[] {
    const rows = this.db
      .prepare('SELECT version_at, text, source_id, media_json FROM message_versions WHERE message_rowid = ? ORDER BY version_at')
      .all(rowid) as { version_at: number; text: string | null; source_id: number; media_json: string | null }[]
    const ids = [...new Set(rows.flatMap((v) => (v.media_json ? (JSON.parse(v.media_json) as number[]) : [])))]
    const byId = new Map(this.mediaByIds(ids).map((m) => [m.id, m]))
    return rows.map((v) => ({
      versionAt: v.version_at,
      text: v.text,
      sourceId: v.source_id,
      media: v.media_json ? (JSON.parse(v.media_json) as number[]).flatMap((id) => byId.get(id) ?? []) : null,
    }))
  }

  private mediaByIds(ids: number[]): MediaDTO[] {
    if (!ids.length) return []
    return (
      this.db
        .prepare(
          `SELECT id, kind, state, mime, size, width, height, duration, file_name, tg_unique_id FROM media WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(ids)) as {
        id: number
        kind: string
        state: MediaState
        mime: string | null
        size: number | null
        width: number | null
        height: number | null
        duration: number | null
        file_name: string | null
        tg_unique_id: string | null
      }[]
    ).map((r) => ({
      id: r.id,
      role: 'main',
      kind: r.kind,
      state: r.state,
      mime: r.mime,
      size: r.size,
      width: r.width,
      height: r.height,
      duration: r.duration,
      fileName: r.file_name,
      url: r.state === 'stored' ? `/media/${r.id}` : null,
      ref: r.tg_unique_id,
    }))
  }


  messageSources(rowid: number): { id: number; kind: string; label: string | null }[] {
    return this.db
      .prepare('SELECT s.id, s.kind, s.label FROM message_sources ms JOIN sources s ON s.id = ms.source_id WHERE ms.message_rowid = ?')
      .all(rowid) as { id: number; kind: string; label: string | null }[]
  }

  // ------------------------------------------------------------------ chats

  chats(opts: { accountId?: number; kinds?: ChatKind[]; q?: string; loggedOnly?: boolean; wipedOnly?: boolean; limit?: number; offset?: number }): ChatDTO[] {
    const where: string[] = []
    const args: unknown[] = []
    if (opts.accountId) (where.push('c.account_id = ?'), args.push(opts.accountId))
    if (opts.kinds?.length) (where.push(`c.kind IN (${opts.kinds.map(() => '?').join(',')})`), args.push(...opts.kinds))
    if (opts.loggedOnly) where.push('c.message_count > 0')
    // Chats whose whole history was wiped on Telegram.
    if (opts.wipedOnly) where.push('c.wiped_at IS NOT NULL')
    if (opts.q) {
      const like = `%${opts.q}%`
      where.push(`(c.title LIKE ? OR c.custom_title LIKE ? OR ${PERSON_NAME_MATCH('c.peer_user_id')})`)
      args.push(like, like, ...Array(PERSON_NAME_PARAMS).fill(like))
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM chats c ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY coalesce(c.last_message_at, 0) DESC, c.chat_id LIMIT ? OFFSET ?`,
      )
      .all(...args, Math.min(opts.limit ?? 200, 1000), opts.offset ?? 0) as ChatRow[]
    return rows.map((r) => this.toChat(r))
  }

  /** What is known about a chat (meant for groups and channels). */
  chatInfo(accountId: number, chatId: number, memberLimit = 500): ChatInfoDTO | null {
    const chat = this.chat(accountId, chatId)
    if (!chat) return null
    const c = chat.chatId
    const one = <T>(sql: string, ...args: unknown[]) => this.db.prepare(sql).get(accountId, c, ...args) as T
    const all = <T>(sql: string, ...args: unknown[]) => this.db.prepare(sql).all(accountId, c, ...args) as T[]
    const row = one<{ first_seen_at: number }>('SELECT first_seen_at FROM chats WHERE account_id = ? AND chat_id = ?')
    const s = one<{ n: number; del: number | null; ed: number | null; first: number | null; last: number | null; senders: number; days: number }>(
      `SELECT count(*) AS n, sum(deleted_at IS NOT NULL) AS del, sum(edit_count > 0) AS ed,
              min(CASE WHEN date >= ${EARLIEST_DATE} THEN date END) AS first, max(date) AS last,
              count(DISTINCT sender_user_id) AS senders, count(DISTINCT date / 86400) AS days
       FROM messages WHERE account_id = ? AND chat_id = ?`,
    )
    const withMedia = one<{ n: number }>(
      `SELECT count(DISTINCT mm.message_rowid) AS n FROM messages m JOIN message_media mm ON mm.message_rowid = m.id AND mm.role = 'main'
       WHERE m.account_id = ? AND m.chat_id = ? AND m.kind <> 'service'`,
    ).n
    const kinds = all<{ kind: string; count: number }>(
      'SELECT kind, count(*) AS count FROM messages WHERE account_id = ? AND chat_id = ? GROUP BY kind ORDER BY count DESC',
    )
    const years = all<{ year: number; count: number; deleted: number }>(
      `SELECT CAST(strftime('%Y', date, 'unixepoch') AS INTEGER) AS year, count(*) AS count, sum(deleted_at IS NOT NULL) AS deleted
       FROM messages WHERE account_id = ? AND chat_id = ? AND date >= ${EARLIEST_DATE} GROUP BY year ORDER BY year`,
    )
    // Title and photo changes (a snapshot that changed neither is left out).
    const snaps = all<{ observed_at: number; title: string | null; photo_media_id: number | null; kind: string; label: string | null }>(
      `SELECT cs.observed_at, cs.title, cs.photo_media_id, s.kind, s.label FROM chat_snapshots cs LEFT JOIN sources s ON s.id = cs.source_id
       WHERE cs.account_id = ? AND cs.chat_id = ? ORDER BY cs.observed_at`,
    )
    const titles: ChatInfoDTO['titles'] = []
    for (const r of snaps) {
      const prev = titles[titles.length - 1]
      if (prev && prev.title === r.title && prev.photoMediaId === r.photo_media_id) continue
      titles.push({ observedAt: r.observed_at, title: r.title, photoMediaId: r.photo_media_id, source: r.kind === 'live' ? 'live session' : (r.label ?? r.kind ?? 'unknown') })
    }
    const renameRows = all<{ date: number; text: string | null; extra_json: string | null; sender_user_id: number | null }>(
      `SELECT date, text, extra_json, sender_user_id FROM messages WHERE account_id = ? AND chat_id = ? AND kind = 'service'
         AND json_extract(extra_json, '$.type') = 'messageChatChangeTitle' ORDER BY date`,
    )
    // "changed the group photo" messages (live, Telegram exports, Safetygram v2), with the new photo when it was kept.
    const photoRows = all<{ id: number; date: number; type: string; sender_user_id: number | null; media_id: number | null }>(
      `SELECT m.id, m.date, json_extract(m.extra_json, '$.type') AS type, m.sender_user_id,
         (SELECT mm.media_id FROM message_media mm JOIN media md ON md.id = mm.media_id WHERE mm.message_rowid = m.id AND mm.role = 'main'
          ORDER BY md.state = 'stored' DESC, mm.media_id LIMIT 1) AS media_id
       FROM messages m WHERE m.account_id = ? AND m.chat_id = ? AND m.kind = 'service'
         AND json_extract(m.extra_json, '$.type') IN (${PHOTO_CHANGE_TYPES.map((t) => `'${t}'`).join(', ')}) ORDER BY m.date, m.id`,
    )
    const service = one<{ joins: number | null; leaves: number | null }>(
      `SELECT sum(json_extract(extra_json, '$.type') IN ('messageChatAddMembers', 'messageChatJoinByLink', 'messageChatJoinByRequest')) AS joins,
              sum(json_extract(extra_json, '$.type') = 'messageChatDeleteMember') AS leaves
       FROM messages WHERE account_id = ? AND chat_id = ? AND kind = 'service'`,
    )
    const owner = (this.db.prepare('SELECT tg_user_id FROM accounts WHERE account_id = ?').get(accountId) as { tg_user_id: number | null } | undefined)?.tg_user_id ?? null
    const memberRows = all<{ id: number; n: number; del: number; first: number; last: number }>(
      `SELECT sender_user_id AS id, count(*) AS n, sum(deleted_at IS NOT NULL) AS del, min(date) AS first, max(date) AS last
       FROM messages WHERE account_id = ? AND chat_id = ? AND sender_user_id IS NOT NULL
       GROUP BY sender_user_id ORDER BY n DESC, sender_user_id LIMIT ?`,
      memberLimit,
    )
    const people = this.dir.identities([
      ...memberRows.map((r) => r.id),
      ...[...renameRows, ...photoRows].flatMap((r) => (r.sender_user_id ? [r.sender_user_id] : [])),
    ])
    const sources = all<{ kind: string; label: string | null; messages: number }>(
      `SELECT s.kind, s.label, count(*) AS messages FROM messages m JOIN message_sources ms ON ms.message_rowid = m.id JOIN sources s ON s.id = ms.source_id
       WHERE m.account_id = ? AND m.chat_id = ? GROUP BY s.id ORDER BY messages DESC`,
    )
    return {
      chat,
      firstSeenAt: row.first_seen_at,
      firstMessageAt: s.first,
      lastMessageAt: s.last,
      stats: { messages: s.n, deleted: s.del ?? 0, edited: s.ed ?? 0, withMedia, senders: s.senders, activeDays: s.days },
      kinds,
      years,
      titles,
      renames: renameRows.map((r) => {
        const extra = r.extra_json ? (JSON.parse(r.extra_json) as { title?: string }) : {}
        const title = extra.title ?? /"(.*)"$/.exec(r.text ?? '')?.[1] ?? r.text ?? ''
        return { date: r.date, title, by: r.sender_user_id ? (people.get(r.sender_user_id) ?? null) : null }
      }),
      photoChanges: photoRows.map((r) => ({
        date: r.date,
        removed: !PHOTO_SET_TYPES.includes(r.type),
        photoMediaId: r.media_id,
        by: r.sender_user_id ? (people.get(r.sender_user_id) ?? null) : null,
      })),
      members: memberRows.flatMap((r) => {
        const person = people.get(r.id)
        return person ? [{ person, messages: r.n, deleted: r.del, firstAt: r.first, lastAt: r.last, isOwner: r.id === owner }] : []
      }),
      memberCount: s.senders,
      joins: service.joins ?? 0,
      leaves: service.leaves ?? 0,
      sources,
    }
  }

  /** A chat; a merged-away chat id gives the chat it was merged into. */
  chat(accountId: number, chatId: number): ChatDTO | null {
    let r = this.db.prepare('SELECT * FROM chats WHERE account_id = ? AND chat_id = ?').get(accountId, chatId) as ChatRow | undefined
    if (!r) {
      const a = this.db.prepare('SELECT to_chat_id FROM chat_aliases WHERE account_id = ? AND from_chat_id = ?').get(accountId, chatId) as
        | { to_chat_id: number }
        | undefined
      if (a) r = this.db.prepare('SELECT * FROM chats WHERE account_id = ? AND chat_id = ?').get(accountId, a.to_chat_id) as ChatRow | undefined
    }
    return r ? this.toChat(r) : null
  }

  private toChat(r: ChatRow): ChatDTO {
    const peer = r.peer_user_id ? this.dir.identity(r.peer_user_id) : null
    return {
      accountId: r.account_id,
      chatId: r.chat_id,
      kind: r.kind,
      title: this.dir.chatTitle(r.account_id, r.chat_id),
      customTitle: r.custom_title,
      telegramTitle: r.title,
      photoMediaId: peer?.photoMediaId ?? r.photo_media_id,
      peer,
      messageCount: r.message_count,
      deletedCount: r.deleted_count,
      lastMessageAt: r.last_message_at,
      wipedAt: r.wiped_at,
      policy: this.settings.getChatPolicy(r.account_id, r.chat_id),
      resolved: this.settings.resolve(r.account_id, r.chat_id, r.kind),
    }
  }

  // ----------------------------------------------------------------- search

  search(opts: {
    q: string
    accountId?: number
    chatId?: number
    senderId?: number
    from?: number
    to?: number
    kind?: string
    deletedOnly?: boolean
    cursor?: string
    limit?: number
  }): SearchResult {
    const limit = Math.min(opts.limit ?? 50, 200)
    const terms = opts.q.trim().split(/\s+/).filter(Boolean)
    const long = terms.filter((t) => [...t].length >= 3)
    const short = terms.filter((t) => [...t].length < 3)
    const where: string[] = []
    const args: unknown[] = []
    let from = 'messages m'
    let snippetExpr = 'NULL'
    if (long.length) {
      from = 'messages_fts f JOIN messages m ON m.id = f.rowid'
      where.push('messages_fts MATCH ?')
      args.push(long.map((t) => `"${t.replaceAll('"', '""')}"`).join(' '))
      snippetExpr = `snippet(messages_fts, 0, '${HL_START}', '${HL_END}', '…', 16)`
    }
    // Too short for the trigram index: match the same text it holds (edited-away text too).
    for (const t of short) (where.push('m.search_text LIKE ?'), args.push(`%${t}%`))
    if (opts.accountId) (where.push('m.account_id = ?'), args.push(opts.accountId))
    if (opts.chatId) (where.push('m.chat_id = ?'), args.push(opts.chatId))
    if (opts.senderId) (where.push('m.sender_user_id = ?'), args.push(opts.senderId))
    if (opts.from) (where.push('m.date >= ?'), args.push(opts.from))
    if (opts.to) (where.push('m.date <= ?'), args.push(opts.to))
    if (opts.kind) (where.push('m.kind = ?'), args.push(opts.kind))
    if (opts.deletedOnly) where.push('m.deleted_at IS NOT NULL')
    const cur = parseCursor(opts.cursor)
    if (cur) (where.push('(m.date, m.id) < (?, ?)'), args.push(cur[0], cur[1]))
    if (!where.length) return { hits: [], next: null }
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLS}, ${snippetExpr} AS snippet FROM ${from}
         WHERE ${where.join(' AND ')} ORDER BY m.date DESC, m.id DESC LIMIT ?`,
      )
      .all(...args, limit + 1) as (MessageRow & { snippet: string | null })[]
    const page = rows.slice(0, limit)
    const msgs = this.toMessages(page)
    const last = page[page.length - 1]
    return {
      hits: msgs.map((m, i) => ({
        message: m,
        chatTitle: this.dir.chatTitle(m.accountId, m.chatId),
        snippet: page[i]!.snippet ?? (m.text ?? '').slice(0, 200),
      })),
      next: rows.length > limit && last ? cursorOf(last.date, last.id) : null,
    }
  }

  /**
   * Photos, videos and GIFs whose file is saved, for the Media page. Newest first;
   * `before` reads older than a "date:rowid" cursor, `after` newer than one.
   */
  mediaBrowse(opts: {
    accountId?: number
    /** Only this chat (with accountId). */
    chatId?: number
    types: MediaType[]
    privateOnly?: boolean
    withOutgoing?: boolean
    before?: string
    after?: string
    limit?: number
  }): MediaBrowseDTO {
    const limit = Math.min(opts.limit ?? 120, 300)
    const kinds = opts.types.flatMap((t) => MEDIA_TYPE_KINDS[t])
    if (!kinds.length) return { items: [], more: false }
    // The first term is the messages_visual indexes', word for word, so SQLite can use them.
    const where = [`m.kind IN (${VISUAL_KINDS.map((k) => `'${k}'`).join(', ')})`, `m.kind IN (${kinds.map(() => '?').join(',')})`]
    const args: unknown[] = [...kinds]
    if (opts.accountId) (where.push('m.account_id = ?'), args.push(opts.accountId))
    if (opts.chatId) (where.push('m.chat_id = ?'), args.push(opts.chatId))
    if (opts.withOutgoing === false) where.push('m.is_outgoing = 0')
    if (opts.privateOnly) where.push("EXISTS (SELECT 1 FROM chats c WHERE c.account_id = m.account_id AND c.chat_id = m.chat_id AND c.kind IN ('private', 'secret'))")
    // Stickers some imports filed as photos or videos (animated .tgs, video .webm, .webp) are left out.
    // CROSS JOIN keeps the message's own files first: otherwise SQLite may walk every saved file for each message.
    where.push(`EXISTS (SELECT 1 FROM message_media mm CROSS JOIN media x ON x.id = mm.media_id WHERE mm.message_rowid = m.id AND mm.role = 'main' AND x.state = 'stored'
      AND x.kind <> 'sticker' AND coalesce(x.ext, '') NOT IN ('tgs', 'webp', 'webm') AND coalesce(x.mime, '') NOT IN ('application/x-tgsticker', 'image/webp', 'video/webm'))`)
    const after = parseCursor(opts.after)
    const before = after ? null : parseCursor(opts.before)
    if (before) (where.push('(m.date, m.id) < (?, ?)'), args.push(before[0], before[1]))
    if (after) (where.push('(m.date, m.id) > (?, ?)'), args.push(after[0], after[1]))
    const dir = after ? 'ASC' : 'DESC'
    const rows = this.db
      // Named, or SQLite may walk every message in the chat or account when few match.
      .prepare(
        `SELECT ${MESSAGE_COLS} FROM messages m INDEXED BY ${opts.chatId ? 'messages_visual_chat' : 'messages_visual'}
         WHERE ${where.join(' AND ')} ORDER BY m.date ${dir}, m.id ${dir} LIMIT ?`,
      )
      .all(...args, limit + 1) as MessageRow[]
    const page = rows.slice(0, limit)
    if (after) page.reverse()
    return {
      items: this.toMessages(page).map((m) => ({ message: m, chatTitle: this.dir.chatTitle(m.accountId, m.chatId) })),
      more: rows.length > limit,
    }
  }

  /** Deleted messages, most recently deleted first. Cursor = "deleted_at:rowid". */
  deleted(opts: { accountId?: number; cursor?: string; limit?: number }): { items: { message: MessageDTO; chatTitle: string }[]; next: string | null } {
    const limit = Math.min(opts.limit ?? 50, 200)
    const where = ['m.deleted_at IS NOT NULL']
    const args: unknown[] = []
    if (opts.accountId) (where.push('m.account_id = ?'), args.push(opts.accountId))
    const cur = parseCursor(opts.cursor)
    if (cur) (where.push('(m.deleted_at, m.id) < (?, ?)'), args.push(cur[0], cur[1]))
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_COLS} FROM messages m WHERE ${where.join(' AND ')} ORDER BY m.deleted_at DESC, m.id DESC LIMIT ?`)
      .all(...args, limit + 1) as MessageRow[]
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    return {
      items: this.toMessages(page).map((m) => ({ message: m, chatTitle: this.dir.chatTitle(m.accountId, m.chatId) })),
      next: rows.length > limit && last ? cursorOf(last.deleted_at!, last.id) : null,
    }
  }

  // ------------------------------------------------------------------ users

  users(opts: {
    q?: string
    deletedOnly?: boolean
    /** Only people with a logged one-to-one chat; counts are that chat's messages (both sides). */
    privateOnly?: boolean
    sort?: PeopleSort
    limit?: number
    offset?: number
  }): (IdentityDTO & { lastActiveAt: number | null; messageCount: number; mergedCount: number })[] {
    const where: string[] = []
    const args: unknown[] = []
    if (opts.deletedOnly) where.push('u.deleted_at IS NOT NULL')
    if (opts.q) {
      where.push(
        `(u.phone LIKE ? OR CAST(u.user_id AS TEXT) = ? OR ${PERSON_NAME_MATCH('u.user_id')})`,
      )
      const like = `%${opts.q}%`
      args.push(like, opts.q.trim(), ...Array(PERSON_NAME_PARAMS).fill(like))
    }
    const privateCount = `(SELECT coalesce(sum(c.message_count), 0) FROM chats c WHERE c.peer_user_id = u.user_id AND c.kind IN ('private', 'secret', 'bot'))`
    if (opts.privateOnly) where.push(`${privateCount} > 0`)
    // Only people we have context for: personal chats, contacts, or senders of logged messages.
    else
      where.push(`(u.is_contact = 1 OR EXISTS (SELECT 1 FROM chats c WHERE c.peer_user_id = u.user_id)
      OR EXISTS (SELECT 1 FROM messages m WHERE m.sender_user_id = u.user_id))`)
    const count = opts.privateOnly ? privateCount : '(SELECT count(*) FROM messages m WHERE m.sender_user_id = u.user_id)'
    const rows = this.db
      .prepare(
        `SELECT u.*, ${count} AS message_count,
           (SELECT count(*) FROM user_aliases a WHERE a.to_user_id = u.user_id) AS merged_count FROM users u
         WHERE ${where.join(' AND ')}
         ORDER BY ${PEOPLE_ORDER[opts.sort ?? (opts.deletedOnly ? 'deleted' : 'active')]}, u.user_id LIMIT ? OFFSET ?`,
      )
      .all(...args, Math.min(opts.limit ?? 100, 500), opts.offset ?? 0) as (Parameters<typeof identityFromRow>[0] & {
      last_active_at: number | null
      message_count: number
      merged_count: number
    })[]
    return rows.map((r) => ({ ...identityFromRow(r), lastActiveAt: r.last_active_at, messageCount: r.message_count, mergedCount: r.merged_count }))
  }

  user(userId: number): UserDetailDTO | null {
    const alias = this.db.prepare('SELECT to_user_id FROM user_aliases WHERE from_user_id = ?').get(userId) as { to_user_id: number } | undefined
    if (alias) userId = alias.to_user_id
    const u = this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId) as
      | (Parameters<typeof identityFromRow>[0] & { deleted_how: string | null; last_active_at: number | null; first_seen_at: number })
      | undefined
    if (!u) return null
    const snapshots = (
      this.db.prepare('SELECT * FROM user_snapshots WHERE user_id = ? ORDER BY observed_at DESC').all(userId) as {
        account_id: number
        observed_at: number
        user_type: string
        first_name: string | null
        last_name: string | null
        username: string | null
        phone: string | null
        bio: string | null
        photo_media_id: number | null
      }[]
    ).map(
      (s): UserSnapshotDTO => ({
        accountId: s.account_id,
        observedAt: s.observed_at,
        userType: s.user_type,
        firstName: s.first_name,
        lastName: s.last_name,
        username: s.username,
        phone: s.phone,
        bio: s.bio,
        photoMediaId: s.photo_media_id,
      }),
    )
    const chats = (
      this.db
        .prepare(
          `SELECT c.account_id, c.chat_id, c.kind, (SELECT count(*) FROM messages m WHERE m.account_id = c.account_id AND m.chat_id = c.chat_id
             AND (c.peer_user_id = ? OR m.sender_user_id = ?)) AS n
           FROM chats c WHERE c.peer_user_id = ? OR EXISTS (SELECT 1 FROM messages m WHERE m.account_id = c.account_id AND m.chat_id = c.chat_id AND m.sender_user_id = ?)`,
        )
        .all(userId, userId, userId, userId) as { account_id: number; chat_id: number; kind: ChatKind; n: number }[]
    ).map((c) => ({ accountId: c.account_id, chatId: c.chat_id, kind: c.kind, title: this.dir.chatTitle(c.account_id, c.chat_id), messageCount: c.n }))
    const successors =
      u.deleted_at && u.phone
        ? (
            this.db
              .prepare('SELECT * FROM users WHERE phone = ? AND user_id <> ? AND first_seen_at >= ?')
              .all(u.phone, userId, u.deleted_at - 86_400_000) as Parameters<typeof identityFromRow>[0][]
          ).map(identityFromRow)
        : []
    return {
      identity: identityFromRow(u),
      deletedHow: u.deleted_how,
      lastActiveAt: u.last_active_at,
      firstSeenAt: u.first_seen_at,
      snapshots,
      chats,
      possibleSuccessors: successors,
    }
  }

  // ------------------------------------------------------------------ stats

  stats(): StatsDTO {
    const one = (sql: string) => (this.db.prepare(sql).get() as { c: number }).c
    const byKind = this.db
      .prepare("SELECT kind, count(*) AS count, coalesce(sum(size), 0) AS bytes FROM media WHERE state = 'stored' GROUP BY kind")
      .all() as { kind: string; count: number; bytes: number }[]
    const pageCount = this.db.pragma('page_count', { simple: true }) as number
    const pageSize = this.db.pragma('page_size', { simple: true }) as number
    return {
      accounts: one("SELECT count(*) AS c FROM accounts WHERE state <> 'logged_out'"),
      chats: one('SELECT count(*) AS c FROM chats WHERE message_count > 0'),
      users: one('SELECT count(*) AS c FROM users'),
      messages: one('SELECT count(*) AS c FROM messages'),
      deletedMessages: one('SELECT count(*) AS c FROM messages WHERE deleted_at IS NOT NULL'),
      deletedAccounts: one('SELECT count(*) AS c FROM users WHERE deleted_at IS NOT NULL'),
      wipedChats: one('SELECT count(*) AS c FROM chats WHERE wiped_at IS NOT NULL'),
      media: {
        stored: byKind.reduce((n, r) => n + r.count, 0),
        storedBytes: byKind.reduce((n, r) => n + r.bytes, 0),
        byKind: Object.fromEntries(byKind.map((r) => [r.kind, { count: r.count, bytes: r.bytes }])),
      },
      dbBytes: pageCount * pageSize,
    }
  }
}

interface ChatRow {
  account_id: number
  chat_id: number
  kind: ChatKind
  peer_user_id: number | null
  title: string | null
  custom_title: string | null
  photo_media_id: number | null
  message_count: number
  deleted_count: number
  last_message_at: number | null
  wiped_at: number | null
}
