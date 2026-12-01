import fs from 'node:fs'
import path from 'node:path'
import type { ChatKind, ForwardDTO } from '@safetygram/shared'
import Database from 'better-sqlite3'
import { privateCall } from '../ingest/calls.ts'
import type { ChatRecord, MediaRef, MessageRecord, UserPatch } from '../ingest/types.ts'
import { basicGroupIdToChatId, channelIdToChatId } from '../util.ts'
import { findSqlite } from './detect.ts'
import { type ImportContext, ImportFormatError, type ImportItem, type ImportReader, type ImportTarget } from './types.ts'
import { blankToNull, filesFingerprint, isDir, parseLooseDate, userTimeline } from './util.ts'

/*
 * Safetygram v1 (2019, Sequelize + SQLite). Only private chats were logged.
 * Tables (Sequelize pluralized): chats, chatnamesets, users, usernamesets,
 * userinfos, messages, messageedits. Message content is a JSON string whose
 * shape depends on `type`:
 *   txt → "text"            pic → [caption, remoteId]       stk → [remoteId]
 *   gif → [caption, thumbRemoteId, animRemoteId, fileName, mime]
 *   ukn → "messageVideo"    (voice notes: type = mime, content = duration)
 * A `thumbnails/` folder next to the database holds cached files (mostly
 * stickers as .webp), named after the remote file id.
 */

type Row = Record<string, unknown>

const TD_TYPE_KIND: Record<string, string> = {
  messageVideo: 'video',
  messageAudio: 'audio',
  messageDocument: 'document',
  messageVoiceNote: 'voice',
  messageVideoNote: 'video_note',
  messageLocation: 'location',
  messageVenue: 'location',
  messageContact: 'contact',
  messagePoll: 'poll',
  messageCall: 'call',
  messageAnimation: 'animation',
  messagePhoto: 'photo',
  messageSticker: 'sticker',
  messageText: 'text',
}

const asNum = (v: unknown): number | null => {
  const n = typeof v === 'bigint' ? Number(v) : typeof v === 'string' && v ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) && n !== 0 ? n : null
}
const asStr = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const truthy = (v: unknown): boolean => v === 1 || v === true || v === '1' || v === 'true'

function parseJson(s: unknown): unknown {
  if (typeof s !== 'string') return s ?? null
  try {
    return JSON.parse(s)
  } catch {
    return s
  }
}

export interface V1Content {
  kind: string
  text: string | null
  media: MediaRef[]
  extra: Record<string, unknown> | null
}

/** Decode a v1 message's (type, content) pair. `file(remoteId)` finds a cached copy. */
export function decodeV1Content(type: unknown, content: unknown, file: (remoteId: string | null) => string | null): V1Content {
  const c = parseJson(content)
  const arr = Array.isArray(c) ? c : []
  const t = String(type ?? 'ukn')
  const ref = (role: MediaRef['role'], kind: string, remote: unknown, meta: Partial<MediaRef> = {}): MediaRef => {
    const r = asStr(remote)
    return { role, kind, tgRemoteId: r, localPath: file(r), ...meta }
  }
  switch (t) {
    case 'txt':
      return { kind: 'text', text: typeof c === 'string' ? c : c === null ? null : String(c), media: [], extra: null }
    case 'pic':
      return { kind: 'photo', text: asStr(arr[0]), media: arr[1] ? [ref('main', 'photo', arr[1])] : [], extra: null }
    case 'stk': {
      const r = asStr(arr[0])
      const local = file(r)
      return {
        kind: 'sticker',
        text: null,
        media: r ? [{ role: 'main', kind: 'sticker', tgRemoteId: r, localPath: local, mime: local?.endsWith('.webp') ? 'image/webp' : null }] : [],
        extra: null,
      }
    }
    case 'gif': {
      const media: MediaRef[] = []
      if (arr[2]) media.push(ref('main', 'animation', arr[2], { fileName: asStr(arr[3]), mime: asStr(arr[4]) }))
      if (arr[1]) media.push(ref('thumbnail', 'thumbnail', arr[1]))
      return { kind: 'animation', text: asStr(arr[0]), media, extra: null }
    }
    case 'vid':
      return { kind: 'video', text: asStr(arr[0]), media: [], extra: null }
    case 'aud':
      return { kind: 'audio', text: null, media: [], extra: null }
    case 'vce':
      return { kind: 'voice', text: null, media: [], extra: null }
    case 'ukn': {
      const td = typeof c === 'string' ? c : null
      // v1 noted only that a call happened.
      if (td === 'messageCall') return { kind: 'call', text: null, media: [], extra: { ...privateCall({}) } }
      return { kind: (td && TD_TYPE_KIND[td]) || 'other', text: null, media: [], extra: td ? { type: td } : null }
    }
    default:
      // Voice notes were stored with the mime type as `type` and the duration as content.
      if (/^audio\//.test(t)) return { kind: 'voice', text: null, media: [], extra: { mime: t, duration: asNum(c) } }
      return { kind: 'other', text: typeof c === 'string' ? c : null, media: [], extra: { type: t } }
  }
}

/** Text of an edit (same encoding as the message's content). */
function editText(type: unknown, content: unknown): string | null {
  return decodeV1Content(type, content, () => null).text
}

function chatOf(r: Row): { chatId: number; kind: ChatKind; peerUserId: number | null } {
  const id = asNum(r.id)!
  const type = String(r.type ?? '').toLowerCase()
  const sg = asNum(r.supergroupId)
  const bg = asNum(r.basicGroupId)
  if (sg) return { chatId: channelIdToChatId(sg), kind: truthy(r.isChannel) ? 'channel' : 'supergroup', peerUserId: null }
  if (bg) return { chatId: basicGroupIdToChatId(bg), kind: 'basic_group', peerUserId: null }
  if (type.includes('secret')) return { chatId: id, kind: 'secret', peerUserId: asNum(r.userId) }
  if (id < 0) return { chatId: id, kind: id <= -1_000_000_000_000 ? 'supergroup' : 'basic_group', peerUserId: null }
  return { chatId: id, kind: 'private', peerUserId: asNum(r.userId) ?? id }
}

export async function openSgV1(target: ImportTarget, tmpDir: string): Promise<ImportReader> {
  if (!target.path) throw new ImportFormatError('A Safetygram v1 database is imported from a path')
  const dbFile = findSqlite(target.path)
  if (!dbFile) throw new ImportFormatError('No SQLite database found')
  const base = path.dirname(dbFile)
  const db = openReadOnly(dbFile, tmpDir)
  const tables = new Map(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => [t.name.toLowerCase(), t.name]),
  )
  if (!tables.has('messages') || !tables.has('chats')) {
    db.close()
    throw new ImportFormatError('This SQLite database is not a Safetygram v1 database (no messages/chats tables)')
  }
  const fingerprint = await filesFingerprint('sg_v1', [dbFile])
  const T = (n: string) => (tables.has(n) ? `"${tables.get(n)}"` : null)
  const all = (n: string, order = 'createdAt'): Row[] => {
    const t = T(n)
    if (!t) return []
    const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name)
    return db.prepare(`SELECT * FROM ${t}${cols.includes(order) ? ` ORDER BY "${order}", rowid` : ' ORDER BY rowid'}`).all() as Row[]
  }

  // Cached files: thumbnails/<remoteId>[.ext]
  const thumbs = new Map<string, string>()
  const thumbDir = path.join(base, 'thumbnails')
  if (isDir(thumbDir)) {
    for (const n of fs.readdirSync(thumbDir)) {
      const full = path.join(thumbDir, n)
      thumbs.set(n, full)
      thumbs.set(n.replace(/\.[a-z0-9]{1,5}$/i, ''), full)
    }
  }
  const used = new Set<string>()
  const file = (remote: string | null): string | null => {
    if (!remote) return null
    const f = thumbs.get(remote) ?? null
    if (f) used.add(f)
    return f
  }

  return {
    format: 'sg_v1',
    label: `Safetygram v1: ${path.basename(dbFile)}`,
    fingerprint,
    async close() {
      db.close()
    },
    async *items(ctx: ImportContext): AsyncGenerator<ImportItem> {
      const at = (r: Row, k = 'createdAt') => parseLooseDate(r[k]) ?? parseLooseDate(r.updatedAt) ?? 0
      yield { t: 'phase', phase: 'People' }
      const people: { at: number; patch: UserPatch }[] = []
      for (const u of all('users')) {
        const id = asNum(u.id)
        if (id) people.push({ at: at(u), patch: { userId: id, phone: blankToNull(asStr(u.phoneNumber)) ?? undefined, isContact: truthy(u.isContact) } })
      }
      for (const n of all('usernamesets')) {
        const id = asNum(n.userId)
        if (id) people.push({ at: at(n), patch: { userId: id, firstName: asStr(n.firstName) ?? '', lastName: asStr(n.lastName), username: asStr(n.username) } })
      }
      for (const i of all('userinfos')) {
        const id = asNum(i.userId)
        if (id) people.push({ at: at(i), patch: { userId: id, bio: asStr(i.bio) } })
      }
      for (const p of userTimeline(people)) yield { t: 'user', ...p }

      yield { t: 'phase', phase: 'Chats' }
      const chats = new Map<number, number>() // v1 chat id → our chat id
      for (const c of all('chats')) {
        const id = asNum(c.id)
        if (!id) continue
        const m = chatOf(c)
        chats.set(id, m.chatId)
        yield { t: 'chat', at: at(c), rec: { chatId: m.chatId, kind: m.kind, peerUserId: m.peerUserId } }
      }
      for (const n of all('chatnamesets')) {
        const id = asNum(n.chatId)
        const chatId = id ? chats.get(id) : undefined
        if (!chatId || chatId > 0) continue // personal chats are named after the user
        const rec: ChatRecord = { chatId, kind: chatId <= -1_000_000_000_000 ? 'supergroup' : 'basic_group', title: asStr(n.name) }
        yield { t: 'chat', at: at(n), rec }
      }

      // Edits, grouped by message.
      const edits = new Map<number, Row[]>()
      for (const e of all('messageedits')) {
        const id = asNum(e.messageId)
        if (!id) continue
        const list = edits.get(id) ?? []
        list.push(e)
        edits.set(id, list)
      }

      const total = (db.prepare(`SELECT count(*) AS c FROM ${T('messages')}`).get() as { c: number }).c
      yield { t: 'phase', phase: 'Messages', total }
      const it = db.prepare(`SELECT * FROM ${T('messages')} ORDER BY rowid`).iterate() as IterableIterator<Row>
      for (const r of it) {
        if (ctx.signal.aborted) return
        const messageId = asNum(r.id)
        const v1Chat = asNum(r.chatId)
        const date = parseLooseDate(r.createdAt)
        if (!messageId || !v1Chat || date === null) continue
        const chatId = chats.get(v1Chat) ?? v1Chat
        const content = decodeV1Content(r.type, r.content, file)
        const isOutgoing = truthy(r.isOutgoing)
        let forward: ForwardDTO | null = null
        if (truthy(r.isForwarded)) {
          const ft = String(r.forwardType ?? '')
          if (ft.endsWith('HiddenUser')) forward = { type: 'hidden_user', name: asStr(r.fordwardName), date: 0 }
          else if (ft.endsWith('User')) forward = { type: 'user', name: null, userId: asNum(r.forwardedUser) ?? undefined, date: 0 }
          else if (ft.endsWith('Channel'))
            forward = { type: 'channel', name: asStr(r.fordwardName), chatId: asNum(r.forwardedChat) ?? undefined, date: 0 }
          else forward = { type: 'unknown', name: asStr(r.fordwardName), date: 0 }
        }
        const reply = asNum(r.replyToMessageId)
        const sender = asNum(r.userId) ?? (chatId > 0 && !isOutgoing ? chatId : ctx.accountUserId)
        const rec: MessageRecord = {
          chatId,
          messageId,
          date: Math.floor(date / 1000),
          senderUserId: sender,
          senderChatId: asNum(r.senderChatId) && asNum(r.senderChatId) !== sender ? asNum(r.senderChatId) : null,
          isOutgoing,
          kind: content.kind,
          text: content.text,
          replyTo: reply ? { chatId, messageId: reply } : null,
          albumId: asStr(r.mediaAlbumId) && r.mediaAlbumId !== '0' ? String(r.mediaAlbumId) : null,
          forward,
          extra: content.extra,
          media: content.media,
          deletedAt: truthy(r.deleted) ? (parseLooseDate(r.deletedAt) ?? parseLooseDate(r.updatedAt) ?? date) : null,
          deletedHow: 'imported',
        }
        const versions = (edits.get(messageId) ?? []).map((e) => ({ text: editText(r.type, e.content), at: at(e) }))
        yield { t: 'message', rec, versions }
      }
      if (thumbs.size && used.size < new Set(thumbs.values()).size) {
        ctx.warn(`${new Set(thumbs.values()).size - used.size} files in thumbnails/ did not belong to any imported message`)
      }
    },
  }
}

/** Open read-only; if that fails (e.g. a WAL database on a read-only mount), work on a copy. */
function openReadOnly(file: string, tmpDir: string): Database.Database {
  try {
    const db = new Database(file, { readonly: true, fileMustExist: true })
    db.prepare('SELECT count(*) FROM sqlite_master').get()
    return db
  } catch {
    fs.mkdirSync(tmpDir, { recursive: true })
    const copy = path.join(tmpDir, 'v1.db')
    fs.copyFileSync(file, copy)
    for (const ext of ['-wal', '-shm']) if (fs.existsSync(file + ext)) fs.copyFileSync(file + ext, copy + ext)
    return new Database(copy, { fileMustExist: true })
  }
}
