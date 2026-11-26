import type { ChatKind, IdentityDTO } from '@safetygram/shared'
import type { DB } from './db/db.ts'
import { displayName } from './util.ts'

interface UserRow {
  user_id: number
  first_name: string | null
  last_name: string | null
  username: string | null
  phone: string | null
  photo_media_id: number | null
  is_bot: number
  deleted_at: number | null
  custom_name?: string | null
}

const SYNTHETIC_USER_BASE = 8_000_000_000_000

export function identityFromRow(r: UserRow): IdentityDTO {
  return {
    userId: r.user_id,
    firstName: r.first_name,
    lastName: r.last_name,
    username: r.username,
    phone: r.phone,
    photoMediaId: r.photo_media_id,
    isBot: r.is_bot === 1,
    deletedAt: r.deleted_at,
    customName: r.custom_name ?? null,
    placeholder: r.user_id >= SYNTHETIC_USER_BASE,
    displayName: r.custom_name
      ? r.custom_name
      : r.first_name || r.last_name || r.username
        ? displayName(r.first_name, r.last_name, r.username)
        : `User ${r.user_id}`,
  }
}

const PERSONAL = new Set<ChatKind>(['private', 'secret', 'bot'])

/** Read-side name resolution shared by the API and alert formatting. */
export class Directory {
  private readonly db: DB

  constructor(db: DB) {
    this.db = db
  }

  identity(userId: number | null | undefined): IdentityDTO | null {
    if (!userId) return null
    const r = this.row(userId)
    return r ? identityFromRow(r) : null
  }

  /** A user's row, following merges (a merged-away id resolves to the person it was merged into). */
  private row(userId: number): UserRow | undefined {
    const r = this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId) as UserRow | undefined
    if (r) return r
    const alias = this.db.prepare('SELECT to_user_id FROM user_aliases WHERE from_user_id = ?').get(userId) as { to_user_id: number } | undefined
    return alias ? (this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(alias.to_user_id) as UserRow | undefined) : undefined
  }

  identities(userIds: Iterable<number>): Map<number, IdentityDTO> {
    const out = new Map<number, IdentityDTO>()
    for (const id of new Set(userIds)) {
      const r = this.row(id)
      if (r) out.set(id, identityFromRow(r))
    }
    return out
  }

  chatTitle(accountId: number, chatId: number): string {
    const c = this.db.prepare('SELECT kind, title, custom_title, peer_user_id FROM chats WHERE account_id = ? AND chat_id = ?').get(accountId, chatId) as
      | { kind: ChatKind; title: string | null; custom_title: string | null; peer_user_id: number | null }
      | undefined
    if (!c) return `Chat ${chatId}`
    if (c.custom_title) return c.custom_title
    if (PERSONAL.has(c.kind) && c.peer_user_id) {
      const who = this.identity(c.peer_user_id)
      if (who) return who.deletedAt ? `${who.displayName} (deleted account)` : who.displayName
    }
    return c.title || `Chat ${chatId}`
  }

  /** Title for any chat id, including ones the account never logged (e.g. forward sources). */
  anyChatTitle(chatId: number): string | null {
    const r = this.db.prepare('SELECT title FROM chats WHERE chat_id = ? AND title IS NOT NULL LIMIT 1').get(chatId) as
      | { title: string }
      | undefined
    return r?.title ?? null
  }

  accountLabel(accountId: number): string {
    const r = this.db.prepare('SELECT label FROM accounts WHERE account_id = ?').get(accountId) as { label: string } | undefined
    return r?.label ?? `Account ${accountId}`
  }

  accountCount(): number {
    return (this.db.prepare("SELECT count(*) AS c FROM accounts WHERE state <> 'logged_out'").get() as { c: number }).c
  }
}
