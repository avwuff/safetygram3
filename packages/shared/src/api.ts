import type { ChatKind, ChatPolicy, ResolvedPolicy } from './settings.ts'

export type AccountState = 'setup' | 'active' | 'paused' | 'logged_out'

/** Simplified tdlib authorization state, as exposed to the UI. */
export type AuthStep =
  | { step: 'starting' }
  | { step: 'phone' }
  | {
      step: 'code'
      phone: string
      /** How this code was delivered. */
      delivery: CodeDelivery
      /** How a resent code would be delivered, if resending is possible. */
      next: CodeDelivery | null
      /** Epoch ms after which "resend" is allowed. */
      resendAt: number
    }
  | { step: 'password'; hint: string }
  | { step: 'qr'; link: string }
  | { step: 'email'; pattern?: string }
  | { step: 'email_code' }
  | { step: 'registration' }
  | { step: 'ready' }
  | { step: 'closed' }
  | { step: 'error'; message: string }

export interface CodeDelivery {
  /** tdlib type without the `authenticationCodeType` prefix, e.g. 'TelegramMessage', 'Sms'. */
  type: string
  /** Expected code length, 0 if unknown. */
  length: number
  /** Missed call: the calling number starts with this prefix; enter the remaining digits. */
  phonePrefix?: string
  /** Fragment: where to read the code. */
  url?: string
  /** SMS word/phrase: first letter(s) hint. */
  firstLetters?: string
}

export interface AccountDTO {
  id: number
  label: string
  tgUserId: number | null
  phone: string | null
  displayName: string | null
  state: AccountState
  auth: AuthStep
  createdAt: number
}

export interface IdentityDTO {
  userId: number
  firstName: string | null
  lastName: string | null
  username: string | null
  phone: string | null
  photoMediaId: number | null
  isBot: boolean
  deletedAt: number | null
  /** Name set by the user (shown instead of the Telegram name). */
  customName: string | null
  /** Made up by an import that couldn't identify this person (no Telegram id). */
  placeholder: boolean
  /** Human-friendly display name, never "Deleted Account". */
  displayName: string
}

/** What repairing media did (or would do, for a dry run). */
export interface MediaRepairDTO {
  /** Media given a file another copy of the same attachment had. */
  relinked: number
  /** Media marked stored again because its file is in the store. */
  found: number
  /** Media marked stored whose file is gone (not changed). */
  missing: number
}

/** One thing the "unused media" tool found. */
export interface OrphanMediaItemDTO {
  /** row: a media record nothing refers to; stray: a file in the media folder no record points at; partial: a copy left by an interrupted save. */
  kind: 'row' | 'stray' | 'partial'
  mediaId: number | null
  /** The file's name (records), or its path inside the media folder (files). */
  name: string
  size: number | null
  mime: string | null
  /** photo, video, profile_photo… (records only). */
  mediaKind: string | null
  state: string | null
  /** Whether deleting it frees a file on disk. */
  hasFile: boolean
  /** Records: own = a file on disk only unused records use (freed); shared = its file is also used by a record that stays (kept); none = no file (never downloaded). */
  file?: 'own' | 'shared' | 'none'
  /** When it was saved (records) or last written (files), unix ms. */
  seenAt: number | null
}

export interface OrphanMediaGroupDTO {
  count: number
  bytes: number
  /** The first few found. */
  sample: OrphanMediaItemDTO[]
}

export interface OrphanMediaDTO {
  /**
   * Media records nothing refers to. `files` files on disk (`bytes`) are used only by them and are freed;
   * `shared` records point at a file a record in use also has (only the record goes); `noFile` records never had a file.
   */
  rows: OrphanMediaGroupDTO & { files: number; shared: number; noFile: number }
  /** Files in the media folder no media record points at. */
  stray: OrphanMediaGroupDTO
  /** Partial copies left in the media folder by interrupted saves. */
  partial: OrphanMediaGroupDTO
  /** Unreferenced media not yet downloaded or decided on (left alone; they have no file). */
  inProgress: number
}

export interface OrphanMediaDeleteDTO {
  /** Media records deleted. */
  rows: number
  /** Files removed from disk, and their size. */
  files: number
  bytes: number
}

/** One thing looked at while repairing an attachment, and what was found. */
export interface MediaRepairStep {
  check: string
  result: string
  /** This step fixed it. */
  ok?: boolean
}

/** Repairing one attachment: whether its file was found, and where it was looked for. */
export interface MediaRepairOneDTO {
  fixed: boolean
  summary: string
  steps: MediaRepairStep[]
}

export interface ChatDTO {
  accountId: number
  chatId: number
  kind: ChatKind
  /** The name shown: one the user set, else Telegram's. */
  title: string
  /** A name the user set (groups and channels). */
  customTitle: string | null
  /** The title Telegram last gave (groups and channels). */
  telegramTitle: string | null
  photoMediaId: number | null
  peer: IdentityDTO | null
  messageCount: number
  deletedCount: number
  lastMessageAt: number | null
  wipedAt: number | null
  policy: ChatPolicy | null
  resolved: ResolvedPolicy
}

/** GET /api/chats/:account/:chat/info: what is known about a group or channel. */
export interface ChatInfoDTO {
  chat: ChatDTO
  /** First noticed by Safetygram (unix ms). */
  firstSeenAt: number
  /** Unix seconds of the oldest and newest logged message. */
  firstMessageAt: number | null
  lastMessageAt: number | null
  stats: {
    messages: number
    deleted: number
    edited: number
    /** Messages with a photo, video, file and so on. */
    withMedia: number
    /** People who sent at least one message. */
    senders: number
    /** Days with at least one message. */
    activeDays: number
  }
  /** Messages by kind (text, photo, ...), most first. */
  kinds: { kind: string; count: number }[]
  /** Messages per year, oldest first. */
  years: { year: number; count: number; deleted: number }[]
  /** Telegram titles and photos over time, oldest first (each a change). */
  titles: { observedAt: number; title: string | null; photoMediaId: number | null; source: string }[]
  /** "changed the title to …" messages in the chat: who renamed it and when. */
  renames: { date: number; title: string; by: IdentityDTO | null }[]
  /**
   * "changed/removed the group photo" messages in the chat, oldest first: when
   * (unix seconds), who, and the new photo (null: removed, or not kept).
   */
  photoChanges: { date: number; removed: boolean; photoMediaId: number | null; by: IdentityDTO | null }[]
  /** Everyone seen sending messages here, most messages first. */
  members: { person: IdentityDTO; messages: number; deleted: number; firstAt: number; lastAt: number; isOwner: boolean }[]
  /** Members seen in total (`members` may be cut short). */
  memberCount: number
  /** Joins and leaves seen as service messages. */
  joins: number
  leaves: number
  /** Where the messages came from. */
  sources: { kind: string; label: string | null; messages: number }[]
}

export type MediaState =
  | 'pending'
  | 'queued'
  | 'stored'
  | 'skipped_policy'
  | 'too_large'
  | 'purged'
  | 'failed'
  | 'unavailable'

export interface MediaDTO {
  id: number
  role: 'main' | 'thumbnail' | 'cover'
  kind: string
  state: MediaState
  mime: string | null
  size: number | null
  width: number | null
  height: number | null
  duration: number | null
  fileName: string | null
  /** URL to fetch bytes when state === 'stored'. */
  url: string | null
  /** Telegram's unique file id; a rich message's blocks point at their files by it. */
  ref: string | null
}

export interface ForwardDTO {
  type: 'user' | 'hidden_user' | 'chat' | 'channel' | 'unknown'
  name: string | null
  userId?: number
  chatId?: number
  date: number
}

export interface MessageDTO {
  rowid: number
  accountId: number
  chatId: number
  messageId: number | null
  date: number
  sender: IdentityDTO | null
  senderChatId: number | null
  senderChatTitle: string | null
  isOutgoing: boolean
  kind: string
  text: string | null
  replyTo: { chatId: number; messageId: number } | null
  albumId: string | null
  forward: ForwardDTO | null
  editCount: number
  deletedAt: number | null
  deletedHow: string | null
  media: MediaDTO[]
  extra: Record<string, unknown> | null
}

export interface MessagePage {
  messages: MessageDTO[]
  /** Cursor for older messages, null if at the start. */
  older: string | null
  /** Cursor for newer messages, null if at the end. */
  newer: string | null
}

export interface MessageVersionDTO {
  versionAt: number
  text: string | null
  sourceId: number
  /** The files this version showed, when an edit replaced them (else null). */
  media: MediaDTO[] | null
}

export interface SearchHit {
  message: MessageDTO
  chatTitle: string
  snippet: string
}

export interface SearchResult {
  hits: SearchHit[]
  next: string | null
}

/** What the Media page can show. */
export type MediaType = 'photo' | 'video' | 'gif'

export interface MediaBrowseItem {
  message: MessageDTO
  chatTitle: string
}

export interface MediaBrowseDTO {
  /** Newest first, whichever way the page was read. */
  items: MediaBrowseItem[]
  /** Whether there are more in the direction asked for. */
  more: boolean
}

export interface UserSnapshotDTO {
  accountId: number
  observedAt: number
  userType: string
  firstName: string | null
  lastName: string | null
  username: string | null
  phone: string | null
  bio: string | null
  photoMediaId: number | null
}

export interface UserDetailDTO {
  identity: IdentityDTO
  deletedHow: string | null
  lastActiveAt: number | null
  firstSeenAt: number
  snapshots: UserSnapshotDTO[]
  chats: { accountId: number; chatId: number; kind: ChatKind; title: string; messageCount: number }[]
  possibleSuccessors: IdentityDTO[]
}

export type EventKind =
  | 'chat_wiped'
  | 'chat_wiped_offline'
  | 'messages_deleted'
  | 'account_deleted'
  | 'name_changed'
  | 'username_changed'
  | 'login'
  | 'login_failed'
  | 'possible_reregistration'

export interface EventDTO {
  id: number
  accountId: number
  at: number
  chatId: number | null
  userId: number | null
  kind: EventKind
  title: string
  detail: Record<string, unknown>
  alertedAt: number | null
  dismissedAt: number | null
  link: string | null
}

export interface StatsDTO {
  accounts: number
  chats: number
  users: number
  messages: number
  deletedMessages: number
  deletedAccounts: number
  wipedChats: number
  media: { stored: number; storedBytes: number; byKind: Record<string, { count: number; bytes: number }> }
  dbBytes: number
}

/** A count in a private chat, split by who sent the messages: you, or the other person. */
export interface SplitCount {
  you: number
  them: number
}

/** Calls in private chats. */
export interface CallTotals {
  total: number
  answered: number
  missed: number
  video: number
  /** Talk time in seconds. */
  seconds: number
}

/**
 * GET /api/users/:id/private-stats: one entry per private chat with the person.
 * Hours and days are in the viewer's time zone (the `tz` offset it sent).
 */
export interface PrivateChatStatsDTO {
  accountId: number
  chatId: number
  title: string
  /** Unix seconds of the oldest and newest logged message. */
  firstMessageAt: number | null
  lastMessageAt: number | null
  /** Days with at least one message. */
  activeDays: number
  messages: SplitCount
  deleted: SplitCount
  edited: SplitCount
  /** Messages with a photo, video, file and so on. */
  withMedia: SplitCount
  /** Characters of text written. */
  characters: SplitCount
  /** Messages by kind (text, photo, ...), most first. */
  kinds: ({ kind: string } & SplitCount)[]
  /** Messages per month ("2024-03"), oldest first, months without messages included. */
  months: ({ month: string; deleted: number } & SplitCount)[]
  /** Messages per hour of the day (24 entries, midnight first). */
  hours: SplitCount[]
  /** Messages per day of the week (7 entries, Sunday first). */
  weekdays: SplitCount[]
  /** The day ("2024-03-15") with the most messages. */
  busiestDay: { day: string; count: number } | null
  /** The longest run of days in a row with messages. */
  longestStreak: { days: number; from: string; to: string } | null
  /** Who wrote first after 6 hours or more without messages. */
  conversationStarts: SplitCount
  /** Median time to answer the other person, in seconds (answers within 12 hours only). */
  medianReply: { you: number | null; them: number | null }
  calls: CallTotals
}

/** GET /api/stats/overview: charts for the Stats page. Hours and days are in the viewer's time zone. */
export interface StatsOverviewDTO {
  /** When it was worked out (unix ms); results are kept for a few minutes. */
  generatedAt: number
  totals: {
    messages: number
    deleted: number
    edited: number
    chats: number
    people: number
    deletedAccounts: number
    wipedChats: number
    mediaStored: number
    mediaBytes: number
    dbBytes: number
  }
  /** Messages per month ("2024-03"), oldest first, months without messages included. */
  months: { month: string; messages: number; deleted: number }[]
  /** Messages by day of the week (7 rows, Sunday first) and hour (24 columns). */
  heat: number[][]
  /** Chats and messages by kind of chat. */
  chatKinds: { kind: 'private' | 'bot' | 'group' | 'channel'; chats: number; messages: number; deleted: number }[]
  /** Messages by kind (text, photo, ...), most first. */
  messageKinds: { kind: string; count: number }[]
  /** Saved media by kind, most bytes first. */
  media: { kind: string; count: number; bytes: number }[]
  /** Groups and channels with the most messages. */
  topChats: { accountId: number; chatId: number; kind: ChatKind; title: string; photoMediaId: number | null; messages: number; deleted: number }[]
  /** Private chats with people (bots left out). */
  private: {
    chats: number
    messages: SplitCount
    deleted: SplitCount
    edited: SplitCount
    months: ({ month: string } & SplitCount)[]
    heat: number[][]
    /** Private chats by the year of their first logged message. */
    newPerYear: { year: number; count: number }[]
    /** The private chats with the most messages. */
    top: { accountId: number; chatId: number; person: IdentityDTO | null; title: string; messages: SplitCount; deleted: number; firstMessageAt: number | null; lastMessageAt: number | null }[]
    calls: CallTotals
  }
}

export interface SessionDTO {
  authenticated: boolean
  setupRequired: boolean
}

/** Server-sent event payloads. */
export type StreamEvent =
  | { type: 'message'; accountId: number; chatId: number }
  | { type: 'event'; event: EventDTO }
  | { type: 'account'; account: AccountDTO }
  | { type: 'import'; job: ImportJobDTO }

// ---------------------------------------------------------------- imports

export const IMPORT_FORMATS = ['sg_v1', 'sg_v2', 'tg_export_json', 'tg_export_html'] as const
export type ImportFormat = (typeof IMPORT_FORMATS)[number]

export const IMPORT_FORMAT_LABELS: Record<ImportFormat, string> = {
  sg_v1: 'Safetygram v1 (SQLite)',
  sg_v2: 'Safetygram v2 (MongoDB)',
  tg_export_json: 'Telegram Desktop export (JSON)',
  tg_export_html: 'Telegram Desktop export (HTML)',
}

export type ImportState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'

export interface ImportCounts {
  chats: number
  chatsNew: number
  users: number
  messages: number
  messagesNew: number
  messagesMerged: number
  messagesDuplicate: number
  deletions: number
  mediaCopied: number
  mediaAlreadyStored: number
  mediaMissing: number
  errors: number
}

export interface ImportProgress {
  phase: string
  /** The first few chats this import wrote to (to offer clean-ups after importing a single chat). */
  chatIds?: number[]
  /** Items (messages, users, ...) processed so far; also the resume checkpoint. */
  processed: number
  /** Estimated total for the current phase, if known. */
  total: number | null
  counts: ImportCounts
  warnings: string[]
  lastErrors: string[]
}

export interface ImportJobDTO {
  id: number
  accountId: number
  format: ImportFormat
  label: string | null
  path: string | null
  state: ImportState
  startedAt: number | null
  finishedAt: number | null
  progress: ImportProgress | null
  error: string | null
  /** For a finished import of a single personal chat: that chat and the person in it. */
  subject: { chatId: number; title: string; peer: IdentityDTO | null } | null
}

export interface ChatMergePlanDTO {
  keep: ChatDTO
  drop: ChatDTO
  /** Why `keep` is kept. */
  reason: string
  /** True when the other direction isn't allowed (`keep` is the chat Telegram still updates). */
  fixed: boolean
}

/** What permanently deleting a chat removes (GET /api/chats/:account/:chat/delete). */
export interface ChatDeletePlanDTO {
  messages: number
  /** Files attached to the chat (messages, edits, chat photos). */
  media: number
  /** Of those, files nothing else uses: removed from the database and, when stored, from disk. */
  mediaRemoved: number
  /** Bytes freed on disk. */
  bytesFreed: number
  /** Files kept because another chat, a person's photo or the like still uses them. */
  mediaKept: number
}

export interface ImportCandidateDTO {
  /** Path relative to the imports directory. */
  path: string
  format: ImportFormat
  label: string
  size: number | null
  modifiedAt: number | null
  /** Latest import job for this backup, if any. */
  lastJob: { id: number; accountId: number; state: ImportState } | null
}

/** A person with the counts the Tools page shows. */
export type PersonSummaryDTO = IdentityDTO & { messageCount: number; lastActiveAt: number | null }

/** Someone who sent messages in a chat, for telling which of them is the account owner. */
export interface ChatSenderDTO {
  person: IdentityDTO
  messageCount: number
  /** Of those, recorded as sent by the account. */
  outgoingCount: number
  /** The account's own Telegram user. */
  isOwner: boolean
  /** The other person in a personal chat. */
  isPeer: boolean
  /** A few of their latest texts here. */
  samples: string[]
}

/** POST /api/chats/:account/:chat/owner */
export interface MarkOwnerResultDTO {
  /** Messages now recorded as the account's own. */
  messages: number
  /** Placeholders from imports merged into the account's own person. */
  merged: number
  /** A group made up by an import became a personal chat with the one person left. */
  personal: boolean
}

/** A deleted account showing no name, whose name history has one. */
export interface NameRecoveryDTO {
  person: PersonSummaryDTO
  /** The newest name in their history. */
  firstName: string | null
  lastName: string | null
  name: string
  /** When that name was last seen. */
  seenAt: number
  /** Other names in their history, newest first. */
  otherNames: string[]
}

/** `chat`: a two-person chat an import made a group of is named like the other record. */
export type DuplicateEvidenceKind = 'username' | 'phone' | 'messages' | 'name' | 'chat'

export interface DuplicateEvidenceDTO {
  kind: DuplicateEvidenceKind
  /** e.g. "@rustyfox", "+4915…", "Rusty Fox", "12 messages in common" */
  detail: string
}

/** Two person records that may be one person: `from` can be merged into `into`. */
export interface DuplicateCandidateDTO {
  from: PersonSummaryDTO
  into: PersonSummaryDTO
  /** Matched by something more specific than a name. */
  strong: boolean
  evidence: DuplicateEvidenceDTO[]
  /** `into` could be merged into `from` instead (both are records Telegram no longer updates). */
  swappable: boolean
}

/**
 * GET /api/tools/groups-to-private: a group an import made up (no Telegram
 * group id) where the account and one other person (under one or more similar
 * names) are the only people, and the other person sent a few messages.
 */
export interface GroupToPrivateDTO {
  accountId: number
  chatId: number
  title: string | null
  messageCount: number
  /** Unix seconds. */
  lastMessageAt: number | null
  /** Messages sent by the account. */
  ownMessages: number
  /** The other person. */
  peer: PersonSummaryDTO
  /** Other records of the same person (similar names), merged into `peer`. */
  alsoAs: PersonSummaryDTO[]
  /** The private chat with `peer`, if there is one: the messages move into it. */
  privateChatId: number | null
}

/** POST /api/tools/groups-to-private */
export interface GroupToPrivateResultDTO {
  accountId: number
  /** The private chat the messages are in now. */
  chatId: number
  peerUserId: number
  /** Records merged into the other person. */
  people: number
}

/** POST /api/users/:id/clear-imported */
export interface ClearImportedDTO {
  messages: number
  chatsRemoved: number
  unmerged: number
  personRemoved: boolean
  sources: { id: number; label: string | null; path: string | null; kind: string; messages: number }[]
}

/** GET /api/users?sort= */
export const PEOPLE_SORTS = ['active', 'deleted', 'messages_desc', 'messages_asc', 'merged', 'name'] as const
export type PeopleSort = (typeof PEOPLE_SORTS)[number]

// ------------------------------------------------------------------- logs

export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace'

export interface LogEntryDTO {
  /** Increases by one per line; ask for lines after the last one seen. */
  seq: number
  level: LogLevel
  /** Epoch ms. */
  time: number
  msg: string
  /** Which part of the server wrote it (tdlib, media, import, http, ...). */
  mod: string | null
  account: number | null
  /** The rest of the line's fields. */
  data: Record<string, unknown>
}

export interface LogsDTO {
  entries: LogEntryDTO[]
  /** seq of the newest line the server has. */
  latest: number
  /** How many lines the server keeps. */
  capacity: number
  /** The most detailed level the server keeps for this page. */
  level: string
}
