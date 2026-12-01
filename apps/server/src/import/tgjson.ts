import fs from 'node:fs'
import path from 'node:path'
import type { CallExtra, ChatKind, ForwardDTO } from '@safetygram/shared'
import { groupCall, privateCall, videoChat } from '../ingest/calls.ts'
import type { ChatRecord, MediaRef, MessageRecord } from '../ingest/types.ts'
import { basicGroupIdToChatId, channelIdToChatId, serverToTdMessageId } from '../util.ts'
import { selectJson, type JsonPath } from './jsonstream.ts'
import { type ImportContext, ImportFormatError, type ImportItem, type ImportReader, type ImportTarget } from './types.ts'
import { filesFingerprint, isDir, isFile, namePatch, resolveExportFile } from './util.ts'

/* Telegram Desktop "Export chat history" / "Export Telegram data" in JSON. */

type J = Record<string, unknown>

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

/** "+1 555 0100" → "15550100" (how Telegram itself reports phone numbers). */
const phoneDigits = (v: unknown): string | undefined => str(v)?.replace(/\D/g, '') || undefined

/** "user123" / "channel456" / "chat789" → ids. */
export function parsePeerId(v: unknown): { userId?: number; chatId?: number } | null {
  if (typeof v === 'number') return { userId: v }
  const m = typeof v === 'string' ? /^(user|channel|chat|group)(\d+)$/.exec(v) : null
  if (!m) return null
  const n = Number(m[2])
  if (m[1] === 'user') return { userId: n }
  if (m[1] === 'channel') return { chatId: channelIdToChatId(n) }
  return { chatId: basicGroupIdToChatId(n) }
}

/** Export chat type → our chat id and kind. */
export function mapExportChat(type: string, id: number, selfId: number | null): { chatId: number; kind: ChatKind; peerUserId: number | null } | null {
  if (id < 0) {
    // Already a tdlib-style id (some exports).
    return { chatId: id, kind: id <= -1_000_000_000_000 ? (type.includes('channel') ? 'channel' : 'supergroup') : 'basic_group', peerUserId: null }
  }
  switch (type) {
    case 'personal_chat':
      return { chatId: id, kind: 'private', peerUserId: id }
    case 'bot_chat':
      return { chatId: id, kind: 'bot', peerUserId: id }
    case 'saved_messages':
      return { chatId: selfId ?? id, kind: 'private', peerUserId: selfId ?? id }
    case 'private_group':
      return { chatId: basicGroupIdToChatId(id), kind: 'basic_group', peerUserId: null }
    case 'private_supergroup':
    case 'public_supergroup':
      return { chatId: channelIdToChatId(id), kind: 'supergroup', peerUserId: null }
    case 'private_channel':
    case 'public_channel':
      return { chatId: channelIdToChatId(id), kind: 'channel', peerUserId: null }
    default:
      return null
  }
}

/** Text as a string or an array of strings and entity objects. */
export function flattenText(t: unknown): string | null {
  if (typeof t === 'string') return t || null
  if (Array.isArray(t)) {
    const s = t.map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' ? String((p as J).text ?? '') : '')).join('')
    return s || null
  }
  return null
}

/** Unix seconds from `<field>_unixtime`, falling back to the local-time `<field>`. */
export function exportTime(m: J, field: 'date' | 'edited'): number | null {
  const u = num(m[`${field}_unixtime`])
  if (u) return u
  const s = str(m[field])
  if (!s) return null
  const t = Date.parse(s) // no zone: the exporting computer's local time (assumed same as ours)
  return Number.isNaN(t) ? null : Math.floor(t / 1000)
}

const MEDIA_TYPE_KIND: Record<string, string> = {
  sticker: 'sticker',
  animation: 'animation',
  video_file: 'video',
  voice_message: 'voice',
  video_message: 'video_note',
  audio_file: 'audio',
}

const ACTIONS: Record<string, (m: J, actor: string) => string> = {
  create_group: (m, a) => `${a} created the group «${str(m.title) ?? ''}»`,
  create_channel: (m, a) => `${a} created the channel «${str(m.title) ?? ''}»`,
  migrate_to_supergroup: (_m, a) => `${a} converted this group to a supergroup`,
  migrate_from_group: (m, a) => `${a} converted «${str(m.title) ?? 'a group'}» to this supergroup`,
  invite_members: (m, a) => `${a} added ${list(m.members)}`,
  remove_members: (m, a) => `${a} removed ${list(m.members)}`,
  join_group_by_link: (_m, a) => `${a} joined the group via invite link`,
  join_group_by_request: (_m, a) => `${a} was accepted into the group`,
  edit_group_title: (m, a) => `${a} changed the group name to «${str(m.title) ?? ''}»`,
  edit_group_photo: (_m, a) => `${a} changed the group photo`,
  delete_group_photo: (_m, a) => `${a} removed the group photo`,
  pin_message: (_m, a) => `${a} pinned a message`,
  clear_history: () => 'History was cleared',
  screenshot_taken: (_m, a) => `${a} took a screenshot`,
  set_messages_ttl: (m, a) => `${a} set messages to auto-delete after ${num(m.period_seconds) ?? 0} s`,
  contact_signup: (_m, a) => `${a} joined Telegram`,
  edit_chat_theme: (_m, a) => `${a} changed the chat theme`,
}

/**
 * Call service actions: "phone_call" (duration_seconds, discard_reason: missed,
 * busy, disconnect, hangup), "group_call" (a video chat; with a duration once
 * it ended), "group_call_scheduled", "invite_to_group_call", "conference_call".
 */
export function exportCall(action: string, m: J): CallExtra | null {
  const duration = m.duration_seconds ?? m.duration
  const ids = (v: unknown): number[] =>
    Array.isArray(v) ? v.map((x) => (typeof x === 'object' && x ? parsePeerId((x as J).id ?? (x as J).user_id)?.userId : parsePeerId(x)?.userId)).filter((x): x is number => !!x) : []
  switch (action) {
    case 'phone_call':
      return privateCall({ video: m.is_video === true || m.video === true, duration, reason: m.discard_reason })
    case 'conference_call':
      return groupCall({ video: m.is_video === true, duration, missed: m.is_missed === true || m.was_missed === true, active: m.is_active === true })
    case 'group_call':
      return videoChat(num(duration) ? 'ended' : 'started', { duration })
    case 'group_call_scheduled':
      return videoChat('scheduled', { scheduledFor: num(m.schedule_date_unixtime) ?? num(m.schedule_date) })
    case 'invite_to_group_call':
      return videoChat('invited', { invitedUserIds: ids(m.members_ids ?? m.member_ids) })
    default:
      return null
  }
}

const list = (v: unknown): string => (Array.isArray(v) ? v.map((x) => String(x ?? 'someone')).join(', ') : 'someone')

export interface ParsedExportMessage {
  rec: MessageRecord
  /** Sender as named by the export (for user identities). */
  sender: { userId: number; name: string | null } | null
}

/** Convert one exported message. `baseDir` is where media paths are relative to. */
export function convertExportMessage(m: J, chatId: number, selfId: number | null, baseDir: string): ParsedExportMessage | null {
  const serverId = num(m.id)
  const date = exportTime(m, 'date')
  if (serverId === null || date === null) return null
  const fromRaw = m.type === 'service' ? (m.actor_id ?? m.from_id) : m.from_id
  const from = parsePeerId(fromRaw)
  const senderUserId = from?.userId ?? null
  const senderChatId = from?.chatId ?? null
  const fromName = str(m.type === 'service' ? (m.actor ?? m.from) : m.from)
  let kind = 'text'
  let text = flattenText(m.text)
  let extra: Record<string, unknown> | null = null
  let versionless = false
  const media: MediaRef[] = []
  const ref = (role: MediaRef['role'], k: string, rel: unknown, meta: Partial<MediaRef> = {}): void => {
    media.push({ role, kind: k, localPath: resolveExportFile(baseDir, str(rel)), ...meta })
  }

  if (m.type === 'service') {
    const action = str(m.action) ?? 'unknown'
    const call = exportCall(action, m)
    if (call) {
      kind = 'call'
      text = null
      extra = { ...call }
      versionless = true
    } else {
      kind = 'service'
      const actor = fromName ?? 'Someone'
      text = ACTIONS[action]?.(m, actor) ?? `${actor}: ${action.replace(/_/g, ' ')}`
      extra = { type: action }
      versionless = true
      // The new group photo: kept for the chat's icon history.
      if (action === 'edit_group_photo' && m.photo !== undefined) {
        ref('main', 'chat_photo', m.photo, { width: num(m.width), height: num(m.height), size: num(m.photo_file_size), mime: 'image/jpeg' })
      }
    }
  } else if (m.photo !== undefined) {
    kind = 'photo'
    ref('main', 'photo', m.photo, { width: num(m.width), height: num(m.height), size: num(m.photo_file_size) })
  } else if (m.file !== undefined || m.media_type !== undefined) {
    const mt = str(m.media_type)
    kind = (mt && MEDIA_TYPE_KIND[mt]) || 'document'
    ref('main', kind, m.file, {
      mime: str(m.mime_type),
      fileName: str(m.file_name),
      duration: num(m.duration_seconds),
      width: num(m.width),
      height: num(m.height),
      size: num(m.file_size),
    })
    if (m.thumbnail !== undefined) ref('thumbnail', 'thumbnail', m.thumbnail, { size: num(m.thumbnail_file_size) })
    if (kind === 'sticker') {
      extra = { emoji: str(m.sticker_emoji) }
      text = text ?? str(m.sticker_emoji)
    }
  } else if (m.contact_information && typeof m.contact_information === 'object') {
    const ci = m.contact_information as J
    const name = [str(ci.first_name), str(ci.last_name)].filter(Boolean).join(' ')
    kind = 'contact'
    text = [name, str(ci.phone_number)].filter(Boolean).join(' ') || null
    extra = { name, phone: str(ci.phone_number) }
  } else if (m.location_information && typeof m.location_information === 'object') {
    const li = m.location_information as J
    kind = 'location'
    extra = { lat: num(li.latitude), lon: num(li.longitude), title: str(m.place_name), address: str(m.address) }
    text = text ?? ([str(m.place_name), str(m.address)].filter(Boolean).join(', ') || null)
  } else if (m.poll && typeof m.poll === 'object') {
    const p = m.poll as J
    const options = Array.isArray(p.answers) ? (p.answers as J[]).map((a) => String(a.text ?? '')) : []
    kind = 'poll'
    text = [str(p.question) ?? '', ...options].join('\n')
    extra = { question: str(p.question), options }
  } else if (m.game_title !== undefined || m.invoice_information !== undefined) {
    kind = 'other'
    extra = { type: m.game_title !== undefined ? 'game' : 'invoice', title: str(m.game_title) }
  }

  let forward: ForwardDTO | null = null
  const fwdName = str(m.forwarded_from)
  if (fwdName || m.forwarded_from_id) {
    const fid = parsePeerId(m.forwarded_from_id)
    forward = fid?.userId
      ? { type: 'user', name: fwdName, userId: fid.userId, date: 0 }
      : fid?.chatId
        ? { type: 'channel', name: fwdName, chatId: fid.chatId, date: 0 }
        : { type: 'unknown', name: fwdName, date: 0 }
  }
  const replyId = num(m.reply_to_message_id)
  const replyPeer = parsePeerId(m.reply_to_peer_id)
  const extras: Record<string, unknown> = { ...(extra ?? {}) }
  if (str(m.author)) extras.author = m.author
  if (str(m.via_bot)) extras.viaBot = m.via_bot
  const rec: MessageRecord = {
    chatId,
    messageId: serverToTdMessageId(serverId),
    date,
    senderUserId,
    senderChatId,
    isOutgoing: selfId !== null && senderUserId === selfId,
    kind,
    text,
    replyTo: replyId ? { chatId: replyPeer?.chatId ?? replyPeer?.userId ?? chatId, messageId: serverToTdMessageId(replyId) } : null,
    forward,
    extra: Object.keys(extras).length ? extras : null,
    editDate: exportTime(m, 'edited'),
    media,
    selfDestructing: num(m.self_destruct_period_seconds) ? true : undefined,
    versionless,
  }
  return { rec, sender: senderUserId ? { userId: senderUserId, name: fromName } : null }
}

export function locate(p: string): string {
  if (isFile(p)) return p
  if (isDir(p) && isFile(path.join(p, 'result.json'))) return path.join(p, 'result.json')
  throw new ImportFormatError('No result.json found')
}

export async function openTgJson(target: ImportTarget): Promise<ImportReader> {
  if (!target.path) throw new ImportFormatError('A Telegram export is imported from a path')
  const file = locate(target.path)
  const baseDir = path.dirname(file)
  const headText = await readHead(file)
  const full = /"personal_information"\s*:/.test(headText) || /"chats"\s*:\s*\{/.test(headText)
  const singleName = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(headText)?.[1]
  const label = full ? 'Full account export' : `Chat: ${singleName ? JSON.parse(`"${singleName}"`) : path.basename(baseDir)}`
  const fingerprint = await filesFingerprint('tg_export_json', [file])
  const exportedAt = Math.floor(fs.statSync(file).mtimeMs)

  return {
    format: 'tg_export_json',
    label,
    fingerprint,
    async *items(ctx: ImportContext): AsyncGenerator<ImportItem> {
      let selfId: number | null = ctx.accountUserId
      const seenUsers = new Set<number>()
      // Current chat (full export: per list entry; single export: the file itself).
      let chatKey = ''
      let meta: { name?: string | null; type?: string; id?: number } = {}
      let chat: { chatId: number; kind: ChatKind } | null = null
      let warnedNoSelf = false

      const want = (p: JsonPath): boolean => {
        const [a, b, , d, e] = p
        if (p.length === 1) return a === 'personal_information' || (!full && (a === 'name' || a === 'type' || a === 'id'))
        if (p.length === 2) return !full && a === 'messages'
        if (p.length === 3) return a === 'contacts' && b === 'list'
        if ((a === 'chats' || a === 'left_chats') && b === 'list') {
          if (p.length === 4) return d === 'name' || d === 'type' || d === 'id'
          if (p.length === 5) return d === 'messages' && typeof e === 'number'
        }
        return false
      }

      yield { t: 'phase', phase: 'Reading export' }
      for await (const { path: p, value } of selectJson(file, want, ctx.signal)) {
        const v = value as J
        if (p[0] === 'personal_information') {
          const uid = num(v.user_id)
          if (uid) {
            selfId = uid
            yield { t: 'self', userId: uid }
            yield {
              t: 'user',
              at: exportedAt,
              patch: {
                userId: uid,
                firstName: str(v.first_name) ?? undefined,
                lastName: v.first_name !== undefined ? str(v.last_name) : undefined,
                username: str(v.username)?.replace(/^@/, '') ?? undefined,
                phone: phoneDigits(v.phone_number),
                bio: v.bio !== undefined ? str(v.bio) : undefined,
              },
            }
            seenUsers.add(uid)
          }
          continue
        }
        if (p[0] === 'contacts') {
          const uid = num(v.user_id)
          if (uid) {
            yield {
              t: 'user',
              at: (num(v.date_unixtime) ?? exportedAt / 1000) * 1000,
              patch: { userId: uid, firstName: str(v.first_name) ?? '', lastName: str(v.last_name), phone: phoneDigits(v.phone_number), isContact: true },
            }
          }
          continue
        }
        // Chat metadata / messages
        const key = full ? `${String(p[0])}/${String(p[2])}` : 'single'
        if (key !== chatKey) {
          chatKey = key
          meta = {}
          chat = null
        }
        const field = full ? p[3] : p[0]
        if (field === 'name') meta.name = typeof value === 'string' ? value : null
        else if (field === 'type') meta.type = String(value)
        else if (field === 'id') meta.id = num(value) ?? undefined
        else if (field === 'messages') {
          if (!chat) {
            if (meta.id === undefined || !meta.type) throw new ImportFormatError('Chat entry has messages before its id/type')
            const mapped = mapExportChat(meta.type, meta.id, selfId)
            if (!mapped) {
              ctx.warn(`Skipped chat «${meta.name ?? meta.id}» of unsupported type ${meta.type}`)
              chat = { chatId: 0, kind: 'private' }
            } else {
              chat = { chatId: mapped.chatId, kind: mapped.kind }
              yield { t: 'phase', phase: `Chat: ${meta.name ?? mapped.chatId}` }
              const rec: ChatRecord = { chatId: mapped.chatId, kind: mapped.kind, peerUserId: mapped.peerUserId, title: meta.name ?? undefined }
              if (mapped.peerUserId && !seenUsers.has(mapped.peerUserId) && meta.name && meta.type !== 'saved_messages') {
                seenUsers.add(mapped.peerUserId)
                yield { t: 'user', at: exportedAt, patch: { userId: mapped.peerUserId, userType: mapped.kind === 'bot' ? 'bot' : undefined, ...namePatch(ctx.db, mapped.peerUserId, meta.name) } }
              }
              yield { t: 'chat', rec, at: exportedAt }
            }
          }
          if (chat.chatId === 0) continue
          if (selfId === null && !warnedNoSelf) {
            warnedNoSelf = true
            ctx.warn('The export does not name its owner and the account is not signed in, so outgoing messages cannot be recognized')
          }
          const parsed = convertExportMessage(v, chat.chatId, selfId, baseDir)
          if (!parsed) {
            ctx.warn('Skipped messages without an id or date')
            continue
          }
          const s = parsed.sender
          if (s && !seenUsers.has(s.userId)) {
            seenUsers.add(s.userId)
            if (s.name === null || s.name === 'Deleted Account') {
              yield { t: 'user', at: exportedAt, patch: { userId: s.userId, userType: 'deleted' } }
            } else {
              const np = namePatch(ctx.db, s.userId, s.name)
              if (np.firstName !== undefined) yield { t: 'user', at: exportedAt, patch: { userId: s.userId, ...np } }
            }
          }
          yield { t: 'message', rec: parsed.rec }
        }
      }
    },
  }
}

async function readHead(file: string): Promise<string> {
  const fd = await fs.promises.open(file, 'r')
  try {
    const b = Buffer.alloc(64 * 1024)
    const { bytesRead } = await fd.read(b, 0, b.length, 0)
    return b.subarray(0, bytesRead).toString('utf8')
  } finally {
    await fd.close()
  }
}
