import type { CallExtra, ChatKind, ForwardDTO } from '@safetygram/shared'
import type * as Td from 'tdlib-types'
import { groupCall, privateCall, videoChat } from '../ingest/calls.ts'
import { richMessage } from './rich.ts'
import type { ChatRecord, MediaRef, MessageRecord, UserPatch, UserType } from '../ingest/types.ts'

/** Convert tdlib objects into normalized records for the MergeEngine. */

export function fileRef(file: Td.file | undefined | null, kind: string, role: MediaRef['role'], meta: Partial<MediaRef> = {}): MediaRef | null {
  if (!file) return null
  return {
    role,
    kind,
    tgUniqueId: file.remote?.unique_id || null,
    tgFileId: file.id,
    tgRemoteId: file.remote?.id || null,
    size: file.size || file.expected_size || null,
    localPath: file.local?.is_downloading_completed ? file.local.path : null,
    ...meta,
  }
}

const compact = <T>(xs: (T | null | undefined)[]): T[] => xs.filter((x): x is T => x !== null && x !== undefined)

const ft = (t: Td.formattedText | undefined | null): string | null => (t?.text ? t.text : null)

/** Calls carry no text: what there is to know is in `extra` (and the same call from another source then matches). */
const call = (extra: CallExtra): ContentParts => ({ kind: 'call', text: null, media: [], extra: { ...extra } })

/** tdlib content types stored as calls (older rows may hold them as 'other'). */
export const CALL_CONTENT_TYPES = [
  'messageCall',
  'messageGroupCall',
  'messageVideoChatScheduled',
  'messageVideoChatStarted',
  'messageVideoChatEnded',
  'messageInviteVideoChatParticipants',
]

export interface ContentParts {
  kind: string
  text: string | null
  media: MediaRef[]
  extra: Record<string, unknown> | null
}

function largestPhotoSize(photo: { sizes: Td.photoSize[] }): Td.photoSize | undefined {
  let best: Td.photoSize | undefined
  for (const s of photo.sizes) if (!best || s.width * s.height > best.width * best.height) best = s
  return best
}

/** Short human text for service messages, so they show (and search) sensibly. */
const SERVICE_TEXT: Record<string, (c: Td.MessageContent) => string> = {
  messageChatAddMembers: () => 'added members',
  messageChatJoinByLink: () => 'joined via invite link',
  messageChatJoinByRequest: () => 'joined (request approved)',
  messageChatDeleteMember: () => 'removed a member',
  messageChatChangeTitle: (c) => `changed the title to "${(c as Td.messageChatChangeTitle).title}"`,
  messageChatChangePhoto: () => 'changed the chat photo',
  messageChatDeletePhoto: () => 'removed the chat photo',
  messagePinMessage: () => 'pinned a message',
  messageScreenshotTaken: () => 'took a screenshot',
  messageContactRegistered: () => 'joined Telegram',
  messageChatSetMessageAutoDeleteTime: (c) => {
    const t = (c as Td.messageChatSetMessageAutoDeleteTime).message_auto_delete_time
    return t ? `set messages to auto-delete after ${t}s` : 'disabled auto-delete'
  },
  messageBasicGroupChatCreate: (c) => `created the group "${(c as Td.messageBasicGroupChatCreate).title}"`,
  messageSupergroupChatCreate: (c) => `created "${(c as Td.messageSupergroupChatCreate).title}"`,
  messageChatUpgradeTo: () => 'upgraded the group',
  messageChatUpgradeFrom: () => 'group was upgraded',
  messageCustomServiceAction: (c) => (c as Td.messageCustomServiceAction).text,
}

export function contentParts(content: Td.MessageContent): ContentParts {
  switch (content._) {
    case 'messageText':
      return {
        kind: 'text',
        text: ft(content.text),
        media: [],
        extra: content.link_preview ? { linkPreview: { url: content.link_preview.url, title: content.link_preview.title } } : null,
      }
    case 'messageRichMessage': {
      const r = richMessage(content.message)
      return { kind: 'rich', text: r.text, media: r.media, extra: { rich: r.doc } }
    }
    case 'messageAnimatedEmoji':
      return { kind: 'text', text: content.emoji, media: [], extra: null }
    case 'messagePhoto': {
      const big = largestPhotoSize(content.photo)
      return {
        kind: 'photo',
        text: ft(content.caption),
        media: compact([fileRef(big?.photo, 'photo', 'main', { width: big?.width, height: big?.height, mime: 'image/jpeg' })]),
        extra: content.has_spoiler ? { spoiler: true } : null,
      }
    }
    case 'messageVideo': {
      const v = content.video
      return {
        kind: 'video',
        text: ft(content.caption),
        media: compact([
          fileRef(v.video, 'video', 'main', { width: v.width, height: v.height, duration: v.duration, mime: v.mime_type, fileName: v.file_name }),
          fileRef(v.thumbnail?.file, 'thumbnail', 'thumbnail', { width: v.thumbnail?.width, height: v.thumbnail?.height }),
        ]),
        extra: null,
      }
    }
    case 'messageAnimation': {
      const a = content.animation
      return {
        kind: 'animation',
        text: ft(content.caption),
        media: compact([
          fileRef(a.animation, 'animation', 'main', { width: a.width, height: a.height, duration: a.duration, mime: a.mime_type, fileName: a.file_name }),
          fileRef(a.thumbnail?.file, 'thumbnail', 'thumbnail'),
        ]),
        extra: null,
      }
    }
    case 'messageAudio': {
      const a = content.audio
      return {
        kind: 'audio',
        text: ft(content.caption),
        media: compact([
          fileRef(a.audio, 'audio', 'main', { duration: a.duration, mime: a.mime_type, fileName: a.file_name }),
          fileRef(a.album_cover_thumbnail?.file, 'thumbnail', 'cover'),
        ]),
        extra: { title: a.title, performer: a.performer },
      }
    }
    case 'messageDocument': {
      const d = content.document
      return {
        kind: 'document',
        text: ft(content.caption),
        media: compact([
          fileRef(d.document, 'document', 'main', { mime: d.mime_type, fileName: d.file_name }),
          fileRef(d.thumbnail?.file, 'thumbnail', 'thumbnail'),
        ]),
        extra: { fileName: d.file_name },
      }
    }
    case 'messageSticker': {
      const s = content.sticker
      return {
        kind: 'sticker',
        text: s.emoji || null,
        media: compact([
          fileRef(s.sticker, 'sticker', 'main', { width: s.width, height: s.height, mime: stickerMime(s.format) }),
          fileRef(s.thumbnail?.file, 'thumbnail', 'thumbnail'),
        ]),
        extra: { emoji: s.emoji, format: s.format._ },
      }
    }
    case 'messageVoiceNote': {
      const v = content.voice_note
      return {
        kind: 'voice',
        text: ft(content.caption),
        media: compact([fileRef(v.voice, 'voice', 'main', { duration: v.duration, mime: v.mime_type || 'audio/ogg' })]),
        extra: null,
      }
    }
    case 'messageVideoNote': {
      const v = content.video_note
      return {
        kind: 'video_note',
        text: null,
        media: compact([
          fileRef(v.video, 'video_note', 'main', { width: v.length, height: v.length, duration: v.duration, mime: 'video/mp4' }),
          fileRef(v.thumbnail?.file, 'thumbnail', 'thumbnail'),
        ]),
        extra: null,
      }
    }
    case 'messagePoll': {
      const q = ft(content.poll.question) ?? ''
      const options = content.poll.options.map((o) => ft(o.text) ?? '')
      return { kind: 'poll', text: [q, ...options].join('\n'), media: [], extra: { question: q, options } }
    }
    case 'messageLocation':
      return { kind: 'location', text: null, media: [], extra: { lat: content.location.latitude, lon: content.location.longitude } }
    case 'messageVenue':
      return {
        kind: 'location',
        text: [content.venue.title, content.venue.address].filter(Boolean).join(', '),
        media: [],
        extra: { lat: content.venue.location.latitude, lon: content.venue.location.longitude, title: content.venue.title },
      }
    case 'messageContact': {
      const c = content.contact
      const name = [c.first_name, c.last_name].filter(Boolean).join(' ')
      return { kind: 'contact', text: [name, c.phone_number].filter(Boolean).join(' '), media: [], extra: { name, phone: c.phone_number, userId: c.user_id } }
    }
    case 'messageDice':
      return { kind: 'dice', text: content.emoji, media: [], extra: { value: content.value } }
    case 'messageCall':
      return call(privateCall({ video: content.is_video, duration: content.duration, reason: content.discard_reason?._ }))
    case 'messageGroupCall':
      return call(
        groupCall({
          video: content.is_video,
          duration: content.duration,
          missed: content.was_missed,
          active: content.is_active,
          participantIds: compact((content.other_participant_ids ?? []).map((s) => (s._ === 'messageSenderUser' ? s.user_id : null))),
        }),
      )
    case 'messageVideoChatScheduled':
      return call(videoChat('scheduled', { scheduledFor: content.start_date || null }))
    case 'messageVideoChatStarted':
      return call(videoChat('started'))
    case 'messageVideoChatEnded':
      return call(videoChat('ended', { duration: content.duration }))
    case 'messageInviteVideoChatParticipants':
      return call(videoChat('invited', { invitedUserIds: content.user_ids ?? [] }))
    case 'messageChatChangePhoto': {
      // The new group photo itself, so the chat's icon history keeps it (and who set it, when).
      const big = largestPhotoSize(content.photo)
      return {
        kind: 'service',
        text: SERVICE_TEXT.messageChatChangePhoto!(content),
        media: compact([fileRef(big?.photo, 'chat_photo', 'main', { width: big?.width, height: big?.height, mime: 'image/jpeg' })]),
        extra: { type: content._ },
      }
    }
    case 'messageExpiredPhoto':
    case 'messageExpiredVideo':
    case 'messageExpiredVideoNote':
    case 'messageExpiredVoiceNote':
      return { kind: 'expired_media', text: null, media: [], extra: { type: content._ } }
    default: {
      const describe = SERVICE_TEXT[content._]
      if (describe) return { kind: 'service', text: describe(content), media: [], extra: { type: content._ } }
      return { kind: 'other', text: null, media: [], extra: { type: content._ } }
    }
  }
}

function stickerMime(format: Td.StickerFormat): string {
  switch (format._) {
    case 'stickerFormatWebp':
      return 'image/webp'
    case 'stickerFormatTgs':
      return 'application/x-tgsticker'
    case 'stickerFormatWebm':
      return 'video/webm'
  }
}

export function forwardOf(info: Td.messageForwardInfo | undefined): ForwardDTO | null {
  if (!info) return null
  const o = info.origin
  switch (o._) {
    case 'messageOriginUser':
      return { type: 'user', name: null, userId: o.sender_user_id, date: info.date }
    case 'messageOriginHiddenUser':
      return { type: 'hidden_user', name: o.sender_name, date: info.date }
    case 'messageOriginChat':
      return { type: 'chat', name: o.author_signature || null, chatId: o.sender_chat_id, date: info.date }
    case 'messageOriginChannel':
      return { type: 'channel', name: o.author_signature || null, chatId: o.chat_id, date: info.date }
  }
}

export function normalizeMessage(m: Td.message): MessageRecord {
  const parts = contentParts(m.content)
  const reply = m.reply_to?._ === 'messageReplyToMessage' ? { chatId: m.reply_to.chat_id || m.chat_id, messageId: m.reply_to.message_id } : null
  return {
    chatId: m.chat_id,
    messageId: m.id,
    date: m.date,
    senderUserId: m.sender_id._ === 'messageSenderUser' ? m.sender_id.user_id : null,
    senderChatId: m.sender_id._ === 'messageSenderChat' ? m.sender_id.chat_id : null,
    isOutgoing: m.is_outgoing,
    kind: parts.kind,
    text: parts.text,
    replyTo: reply && reply.messageId ? reply : null,
    albumId: m.media_album_id && m.media_album_id !== '0' ? m.media_album_id : null,
    forward: forwardOf(m.forward_info),
    extra: parts.extra,
    raw: m,
    editDate: m.edit_date || null,
    media: parts.media,
    selfDestructing: Boolean(m.self_destruct_type) || (m.content._ === 'messagePhoto' && m.content.is_secret),
  }
}

/** Content-only record for edits (updateMessageContent). */
export function normalizeContent(chatId: number, messageId: number, content: Td.MessageContent, editDate: number | null): MessageRecord {
  const parts = contentParts(content)
  return {
    chatId,
    messageId,
    date: 0,
    isOutgoing: false,
    kind: parts.kind,
    text: parts.text,
    extra: parts.extra,
    raw: content,
    editDate,
    media: parts.media,
  }
}

export function userTypeOf(t: Td.UserType): UserType {
  switch (t._) {
    case 'userTypeRegular':
      return 'regular'
    case 'userTypeBot':
      return 'bot'
    case 'userTypeDeleted':
      return 'deleted'
    default:
      return 'unknown'
  }
}

export function normalizeUser(u: Td.user): UserPatch {
  const type = userTypeOf(u.type)
  if (type === 'deleted') return { userId: u.id, userType: 'deleted' }
  return {
    userId: u.id,
    userType: type,
    firstName: u.first_name,
    lastName: u.last_name,
    username: u.usernames?.editable_username || u.usernames?.active_usernames[0] || null,
    phone: u.phone_number || undefined, // empty = hidden by privacy, not "removed"
    isContact: u.is_contact,
    photo: u.profile_photo ? fileRef(u.profile_photo.big, 'profile_photo', 'main') : null,
  }
}

/** Last-online timestamp (ms) from a user status, when tdlib exposes one. */
export function statusSeenAt(status: Td.UserStatus, nowMs: number): number | null {
  switch (status._) {
    case 'userStatusOnline':
      return nowMs
    case 'userStatusOffline':
      return status.was_online ? status.was_online * 1000 : null
    default:
      return null
  }
}

export function chatKindOf(type: Td.ChatType, isBotUser: (userId: number) => boolean): { kind: ChatKind; peerUserId: number | null } {
  switch (type._) {
    case 'chatTypePrivate':
      return { kind: isBotUser(type.user_id) ? 'bot' : 'private', peerUserId: type.user_id }
    case 'chatTypeSecret':
      return { kind: 'secret', peerUserId: type.user_id }
    case 'chatTypeBasicGroup':
      return { kind: 'basic_group', peerUserId: null }
    case 'chatTypeSupergroup':
      return { kind: type.is_channel ? 'channel' : 'supergroup', peerUserId: null }
  }
}

export function normalizeChat(chat: Td.chat, isBotUser: (userId: number) => boolean): ChatRecord {
  const { kind, peerUserId } = chatKindOf(chat.type, isBotUser)
  return {
    chatId: chat.id,
    kind,
    peerUserId,
    title: chat.title,
    photo: chat.photo ? fileRef(chat.photo.big, 'chat_photo', 'main') : null,
  }
}
