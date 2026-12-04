import { z } from 'zod'

/**
 * How a chat is classified for policy purposes. Secret chats are not
 * supported (tdlib is started without them); ones from older archives and
 * imports follow the private chat rules.
 */
export const POLICY_KINDS = ['private', 'bot', 'group', 'channel'] as const
export type PolicyKind = (typeof POLICY_KINDS)[number]

/** Stored chat kinds (finer than policy kinds). */
export const CHAT_KINDS = ['private', 'secret', 'bot', 'basic_group', 'supergroup', 'channel'] as const
export type ChatKind = (typeof CHAT_KINDS)[number]

export function policyKindOf(kind: ChatKind): PolicyKind {
  switch (kind) {
    case 'basic_group':
    case 'supergroup':
      return 'group'
    case 'secret':
      return 'private'
    default:
      return kind
  }
}

export const MEDIA_KINDS = [
  'photo',
  'video',
  'animation',
  'voice',
  'video_note',
  'audio',
  'document',
  'sticker',
] as const
export type MediaKind = (typeof MEDIA_KINDS)[number]

const MB = 1024 * 1024

export const MediaPolicySchema = z.object({
  download: z.boolean(),
  kinds: z.array(z.enum(MEDIA_KINDS)),
  maxSizeBytes: z.number().int().nonnegative(),
  /** null = keep forever */
  retentionDays: z.number().int().positive().nullable(),
})
export type MediaPolicy = z.infer<typeof MediaPolicySchema>

export const KindPolicySchema = z.object({
  logMessages: z.boolean(),
  media: MediaPolicySchema,
})
export type KindPolicy = z.infer<typeof KindPolicySchema>

const ALL_MEDIA = [...MEDIA_KINDS]

export const DEFAULT_KIND_POLICIES: Record<PolicyKind, KindPolicy> = {
  private: { logMessages: true, media: { download: true, kinds: ALL_MEDIA, maxSizeBytes: 50 * MB, retentionDays: null } },
  bot: { logMessages: true, media: { download: true, kinds: ['photo', 'document'], maxSizeBytes: 10 * MB, retentionDays: null } },
  group: { logMessages: false, media: { download: true, kinds: ['photo', 'voice'], maxSizeBytes: 10 * MB, retentionDays: 30 } },
  channel: { logMessages: false, media: { download: false, kinds: [], maxSizeBytes: 0, retentionDays: null } },
}

export const AlertSettingsSchema = z.object({
  /** Base URL of this instance as reachable from your phone, for links in alerts (optional). */
  publicUrl: z.string(),
  telegramBot: z.object({
    enabled: z.boolean(),
    token: z.string(),
    /** Default chat to send alerts to. */
    chatId: z.string(),
    /** Optional per-account destination chat (account_id → chat id). */
    perAccountChatId: z.record(z.string(), z.string()),
  }),
  webhook: z.object({ enabled: z.boolean(), url: z.string() }),
  ntfy: z.object({ enabled: z.boolean(), url: z.string(), token: z.string() }),
  messageDeletions: z.enum(['instant', 'hourly', 'off']),
  /** Also show and alert deleted messages in groups and channels (people delete their own all the time there). */
  groupMessageDeletions: z.boolean(),
  accountDeletion: z.object({
    privatePartners: z.boolean(),
    contacts: z.boolean(),
    groupMembers: z.boolean(),
  }),
  logins: z.boolean(),
})
export type AlertSettings = z.infer<typeof AlertSettingsSchema>

export const RetentionOverridesSchema = z.object({
  pinDeletedMessageMedia: z.boolean(),
  pinWipedChatMedia: z.boolean(),
  pinDeletedAccountMedia: z.boolean(),
  /** Always capture partner/contact profile photos regardless of policy. */
  alwaysKeepProfilePhotos: z.boolean(),
  /** Capture self-destructing media immediately even if policy says no. */
  alwaysCaptureSelfDestructing: z.boolean(),
})
export type RetentionOverrides = z.infer<typeof RetentionOverridesSchema>

export const DetectionSettingsSchema = z.object({
  /** Hours between offline-wipe reconcile runs. */
  reconcileIntervalHours: z.number().positive(),
  /** Hours between deleted-account refresh sweeps. */
  accountSweepIntervalHours: z.number().positive(),
})
export type DetectionSettings = z.infer<typeof DetectionSettingsSchema>

export const GlobalSettingsSchema = z.object({
  policies: z.object({
    private: KindPolicySchema,
    bot: KindPolicySchema,
    group: KindPolicySchema,
    channel: KindPolicySchema,
  }),
  retention: RetentionOverridesSchema,
  alerts: AlertSettingsSchema,
  detection: DetectionSettingsSchema,
})
export type GlobalSettings = z.infer<typeof GlobalSettingsSchema>

export const DEFAULT_SETTINGS: GlobalSettings = {
  policies: DEFAULT_KIND_POLICIES,
  retention: {
    pinDeletedMessageMedia: true,
    pinWipedChatMedia: true,
    pinDeletedAccountMedia: true,
    alwaysKeepProfilePhotos: true,
    alwaysCaptureSelfDestructing: true,
  },
  alerts: {
    publicUrl: '',
    telegramBot: { enabled: false, token: '', chatId: '', perAccountChatId: {} },
    webhook: { enabled: false, url: '' },
    ntfy: { enabled: false, url: '', token: '' },
    messageDeletions: 'hourly',
    groupMessageDeletions: false,
    accountDeletion: { privatePartners: true, contacts: true, groupMembers: false },
    logins: true,
  },
  detection: {
    reconcileIntervalHours: 6,
    accountSweepIntervalHours: 12,
  },
}

/** Per-account overrides: any subset of kind policies. */
export const AccountSettingsSchema = z.object({
  policies: z.partialRecord(z.enum(POLICY_KINDS), KindPolicySchema),
})
export type AccountSettings = z.infer<typeof AccountSettingsSchema>

/** Per-chat override. `mode: 'ignore'` = do not log anything. */
export const ChatPolicySchema = z.object({
  mode: z.enum(['inherit', 'custom', 'ignore']),
  logMessages: z.boolean().optional(),
  media: MediaPolicySchema.optional(),
  /** Watch this chat's partner for account deletion even if not covered by alert defaults. */
  watch: z.boolean().optional(),
})
export type ChatPolicy = z.infer<typeof ChatPolicySchema>

export interface ResolvedPolicy {
  logMessages: boolean
  media: MediaPolicy
  source: 'global' | 'account' | 'chat'
}

/** Policy resolution: chat override > account kind default > global kind default. */
export function resolvePolicy(
  kind: ChatKind,
  global: GlobalSettings,
  account: AccountSettings | null,
  chat: ChatPolicy | null,
): ResolvedPolicy {
  const pk = policyKindOf(kind)
  const accountKind = account?.policies[pk]
  const base = accountKind ?? global.policies[pk]
  const source = accountKind ? 'account' : 'global'
  if (!chat || chat.mode === 'inherit') return { ...base, source }
  if (chat.mode === 'ignore') {
    return {
      logMessages: false,
      media: { download: false, kinds: [], maxSizeBytes: 0, retentionDays: null },
      source: 'chat',
    }
  }
  return {
    logMessages: chat.logMessages ?? base.logMessages,
    media: chat.media ?? base.media,
    source: 'chat',
  }
}

/** Deep-merge a partial settings object onto defaults (used when loading stored settings). */
export function withDefaults<T>(defaults: T, stored: unknown): T {
  if (stored === undefined || stored === null) return structuredClone(defaults)
  if (typeof defaults !== 'object' || defaults === null || Array.isArray(defaults)) return stored as T
  if (typeof stored !== 'object' || Array.isArray(stored)) return structuredClone(defaults)
  const out: Record<string, unknown> = {}
  const d = defaults as Record<string, unknown>
  const s = stored as Record<string, unknown>
  for (const key of new Set([...Object.keys(d), ...Object.keys(s)])) {
    out[key] = key in d ? withDefaults(d[key], s[key]) : s[key]
  }
  return out as T
}
