import {
  type AccountSettings,
  AccountSettingsSchema,
  type ChatKind,
  type ChatPolicy,
  ChatPolicySchema,
  DEFAULT_SETTINGS,
  type GlobalSettings,
  GlobalSettingsSchema,
  POLICY_KINDS,
  type ResolvedPolicy,
  resolvePolicy,
  withDefaults,
} from '@safetygram/shared'
import type { DB } from './db/db.ts'

const GLOBAL_KEY = 'settings'

/** Stored account settings without policies for kinds that no longer exist (secret chats). */
function knownKinds(stored: { policies?: Record<string, unknown> }): unknown {
  const kinds: readonly string[] = POLICY_KINDS
  return { ...stored, policies: Object.fromEntries(Object.entries(stored.policies ?? {}).filter(([k]) => kinds.includes(k))) }
}
const ACCOUNT_KEY = 'account_settings'

/** Typed settings with defaults, cached in memory and invalidated on write. */
export class SettingsStore {
  private global: GlobalSettings | null = null
  private accounts = new Map<number, AccountSettings>()
  private chatPolicies = new Map<string, ChatPolicy | null>()
  private readonly db: DB

  constructor(db: DB) {
    this.db = db
  }

  getGlobal(): GlobalSettings {
    if (!this.global) {
      const row = this.db.prepare('SELECT value_json FROM settings WHERE scope = 0 AND key = ?').get(GLOBAL_KEY) as
        | { value_json: string }
        | undefined
      const merged = withDefaults(DEFAULT_SETTINGS, row ? JSON.parse(row.value_json) : undefined)
      this.global = GlobalSettingsSchema.parse(merged)
    }
    return this.global
  }

  setGlobal(value: GlobalSettings): GlobalSettings {
    const parsed = GlobalSettingsSchema.parse(value)
    const before = this.getGlobal()
    this.db
      .prepare('INSERT INTO settings (scope, key, value_json) VALUES (0, ?, ?) ON CONFLICT DO UPDATE SET value_json = excluded.value_json')
      .run(GLOBAL_KEY, JSON.stringify(parsed))
    this.global = parsed
    for (const fn of [...this.globalListeners]) fn(parsed, before)
    return parsed
  }

  private globalListeners = new Set<(next: GlobalSettings, before: GlobalSettings) => void>()

  /**
   * Run `fn` after every change of the global settings, for work that set
   * itself up from them (timers). Most settings are read when used and need
   * no listener. Returns the unsubscribe.
   */
  onGlobalChange(fn: (next: GlobalSettings, before: GlobalSettings) => void): () => void {
    this.globalListeners.add(fn)
    return () => this.globalListeners.delete(fn)
  }

  getAccount(accountId: number): AccountSettings {
    let s = this.accounts.get(accountId)
    if (!s) {
      const row = this.db.prepare('SELECT value_json FROM settings WHERE scope = ? AND key = ?').get(accountId, ACCOUNT_KEY) as
        | { value_json: string }
        | undefined
      s = AccountSettingsSchema.parse(knownKinds(row ? JSON.parse(row.value_json) : { policies: {} }))
      this.accounts.set(accountId, s)
    }
    return s
  }

  setAccount(accountId: number, value: AccountSettings): AccountSettings {
    const parsed = AccountSettingsSchema.parse(value)
    this.db
      .prepare('INSERT INTO settings (scope, key, value_json) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value_json = excluded.value_json')
      .run(accountId, ACCOUNT_KEY, JSON.stringify(parsed))
    this.accounts.set(accountId, parsed)
    return parsed
  }

  getChatPolicy(accountId: number, chatId: number): ChatPolicy | null {
    const key = `${accountId}:${chatId}`
    if (!this.chatPolicies.has(key)) {
      const row = this.db.prepare('SELECT policy_json FROM chat_policies WHERE account_id = ? AND chat_id = ?').get(accountId, chatId) as
        | { policy_json: string }
        | undefined
      this.chatPolicies.set(key, row ? ChatPolicySchema.parse(JSON.parse(row.policy_json)) : null)
    }
    return this.chatPolicies.get(key) ?? null
  }

  setChatPolicy(accountId: number, chatId: number, policy: ChatPolicy | null): void {
    const key = `${accountId}:${chatId}`
    if (!policy || (policy.mode === 'inherit' && !policy.watch)) {
      this.db.prepare('DELETE FROM chat_policies WHERE account_id = ? AND chat_id = ?').run(accountId, chatId)
      this.chatPolicies.set(key, null)
      return
    }
    const parsed = ChatPolicySchema.parse(policy)
    this.db
      .prepare('INSERT INTO chat_policies (account_id, chat_id, policy_json) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET policy_json = excluded.policy_json')
      .run(accountId, chatId, JSON.stringify(parsed))
    this.chatPolicies.set(key, parsed)
  }

  resolve(accountId: number, chatId: number, kind: ChatKind): ResolvedPolicy {
    return resolvePolicy(kind, this.getGlobal(), this.getAccount(accountId), this.getChatPolicy(accountId, chatId))
  }

  /** Chats with any explicit per-chat policy row. */
  listChatPolicies(accountId: number): { chatId: number; policy: ChatPolicy }[] {
    const rows = this.db.prepare('SELECT chat_id, policy_json FROM chat_policies WHERE account_id = ?').all(accountId) as {
      chat_id: number
      policy_json: string
    }[]
    return rows.map((r) => ({ chatId: r.chat_id, policy: ChatPolicySchema.parse(JSON.parse(r.policy_json)) }))
  }

  /** Raw key/value for internal state (e.g. admin password hash). */
  getInternal(key: string): string | null {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE scope = -1 AND key = ?').get(key) as { value_json: string } | undefined
    return row ? (JSON.parse(row.value_json) as string) : null
  }

  setInternal(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (scope, key, value_json) VALUES (-1, ?, ?) ON CONFLICT DO UPDATE SET value_json = excluded.value_json')
      .run(key, JSON.stringify(value))
  }
}
