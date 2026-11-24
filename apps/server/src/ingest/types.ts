import type { ChatKind, ForwardDTO } from '@safetygram/shared'

/**
 * Normalized records. Every data source (live tdlib, Telegram exports, old
 * Safetygram databases) is converted to these before reaching the MergeEngine.
 */

export type UserType = 'regular' | 'bot' | 'deleted' | 'unknown'

/** Any field left `undefined` means "not known by this source": keep the previous value. */
export interface UserPatch {
  userId: number
  userType?: UserType
  firstName?: string | null
  lastName?: string | null
  username?: string | null
  phone?: string | null
  bio?: string | null
  isContact?: boolean
  photo?: MediaRef | null
}

export interface ChatRecord {
  chatId: number
  kind: ChatKind
  peerUserId?: number | null
  title?: string | null
  photo?: MediaRef | null
}

export interface MediaRef {
  role: 'main' | 'thumbnail' | 'cover'
  kind: string
  /** Telegram's stable cross-account file id (remote.unique_id). */
  tgUniqueId?: string | null
  /** tdlib's per-session file id (only valid in the tdlib session that issued it). */
  tgFileId?: number | null
  /** Telegram's persistent remote file id (works across tdlib restarts via getRemoteFile). */
  tgRemoteId?: string | null
  size?: number | null
  mime?: string | null
  fileName?: string | null
  width?: number | null
  height?: number | null
  duration?: number | null
  /** Already-downloaded file on disk (live tdlib cache, or an import). */
  localPath?: string | null
}

export interface MessageRecord {
  chatId: number
  /** tdlib message id; null for sources without usable ids. */
  messageId: number | null
  /** unix seconds */
  date: number
  senderUserId?: number | null
  senderChatId?: number | null
  isOutgoing: boolean
  kind: string
  text: string | null
  replyTo?: { chatId: number; messageId: number } | null
  albumId?: string | null
  forward?: ForwardDTO | null
  extra?: Record<string, unknown> | null
  raw?: unknown
  /** unix seconds; when set, `text` is the version as of this edit. */
  editDate?: number | null
  media: MediaRef[]
  selfDestructing?: boolean
  /** Imports may already know the message was deleted (unix ms). */
  deletedAt?: number | null
  deletedHow?: string | null
  /**
   * The text is a description made up by the source (e.g. an export's service
   * message), not Telegram's own: never record it as a new text version.
   */
  versionless?: boolean
  /**
   * The sender/outgoing flag is inferred by the importer (HTML exports name
   * senders only by display name), and a later run of the same import may
   * infer it better: on a row whose only source is this one, overwrite them
   * instead of only filling gaps.
   */
  reattribute?: boolean
}
