import type { ChatKind } from '@safetygram/shared'
import type { DB } from '../db/db.ts'
import { isSyntheticChat, isSyntheticUser } from '../ingest/consolidate.ts'
import { normalizeName } from '../util.ts'

export interface NamedChat {
  chat_id: number
  kind: ChatKind
  peer_user_id: number | null
}

/** Result of looking a name up: the one match, or why there is none. */
export type NameLookup<T> = { found: T; ambiguous: false } | { found: null; ambiguous: boolean }

const key = (...parts: (string | null)[]) => {
  const n = normalizeName(parts.filter(Boolean).join(' '))
  return n && n !== 'deleted account' ? n : null
}

/** name -> ids, in two tiers: what something is called now (incl. a name the user set), and what it was called before. */
class Tiers {
  readonly now = new Map<string, Set<number>>()
  readonly before = new Map<string, Set<number>>()
  add(tier: 'now' | 'before', name: string | null, id: number) {
    if (!name) return
    const m = this[tier]
    let s = m.get(name)
    if (!s) m.set(name, (s = new Set()))
    s.add(id)
  }
  /**
   * The one thing called `name`. Real records win over placeholders made by
   * imports; among either, one called that now wins over one called that
   * before. Two at the first level that has any are ambiguous.
   */
  pick(name: string, synthetic: (id: number) => boolean): NameLookup<number> {
    const k = key(name)
    if (!k) return { found: null, ambiguous: false }
    for (const placeholders of [false, true]) {
      for (const tier of [this.now, this.before]) {
        const ids = [...(tier.get(k) ?? [])].filter((id) => synthetic(id) === placeholders)
        if (!ids.length) continue
        return ids.length === 1 ? { found: ids[0]!, ambiguous: false } : { found: null, ambiguous: true }
      }
    }
    return { found: null, ambiguous: false }
  }
}

/**
 * Finds the chats and people an HTML export names, among those already known
 * to an account. Names are compared without case, accents or punctuation, and
 * include names the user set and earlier names (from name history), so a
 * person renamed since, or merged from an earlier import, is still found.
 */
export class NameIndex {
  private readonly db: DB
  private readonly accountId: number
  private chats: { privates: Tiers; groups: Tiers; rows: Map<number, NamedChat> } | null = null
  private readonly senders = new Map<number, Tiers>()

  constructor(db: DB, accountId: number) {
    this.db = db
    this.accountId = accountId
  }

  /** The known personal chat with someone called `name`. */
  privateChat(name: string): NameLookup<NamedChat> {
    const c = this.loadChats()
    const r = c.privates.pick(name, (chatId) => {
      const peer = c.rows.get(chatId)?.peer_user_id
      return peer === null || peer === undefined || isSyntheticUser(peer)
    })
    return r.found === null ? r : { found: c.rows.get(r.found)!, ambiguous: false }
  }

  /** The known group or channel called `name`. */
  groupChat(name: string): NameLookup<NamedChat> {
    const c = this.loadChats()
    const r = c.groups.pick(name, isSyntheticChat)
    return r.found === null ? r : { found: c.rows.get(r.found)!, ambiguous: false }
  }

  /** Someone called `name` who has sent messages in chat `chatId`. */
  senderIn(chatId: number, name: string): NameLookup<number> {
    const id = this.resolveChat(chatId)
    let t = this.senders.get(id)
    if (!t) {
      t = new Tiers()
      const ids = (
        this.db
          .prepare('SELECT DISTINCT sender_user_id AS id FROM messages WHERE account_id = ? AND chat_id = ? AND sender_user_id IS NOT NULL')
          .all(this.accountId, id) as { id: number }[]
      ).map((r) => r.id)
      this.addPeople(t, ids)
      this.senders.set(id, t)
    }
    return t.pick(name, isSyntheticUser)
  }

  /** Forget what is known about chat `chatId`'s senders (after adding some). */
  forgetSenders(chatId: number): void {
    this.senders.delete(this.resolveChat(chatId))
  }

  private resolveChat(chatId: number): number {
    const a = this.db.prepare('SELECT to_chat_id FROM chat_aliases WHERE account_id = ? AND from_chat_id = ?').get(this.accountId, chatId) as
      | { to_chat_id: number }
      | undefined
    return a?.to_chat_id ?? chatId
  }

  private loadChats() {
    if (this.chats) return this.chats
    const rows = new Map<number, NamedChat>()
    const privates = new Tiers()
    const groups = new Tiers()
    const all = this.db
      .prepare(`SELECT chat_id, kind, peer_user_id, title, custom_title FROM chats WHERE account_id = ? AND kind <> 'secret'`)
      .all(this.accountId) as (NamedChat & { title: string | null; custom_title: string | null })[]
    const byPeer = new Map<number, number[]>()
    for (const c of all) {
      rows.set(c.chat_id, { chat_id: c.chat_id, kind: c.kind, peer_user_id: c.peer_user_id })
      if (c.kind === 'private' || c.kind === 'bot') {
        if (c.peer_user_id === null) continue
        const l = byPeer.get(c.peer_user_id)
        if (l) l.push(c.chat_id)
        else byPeer.set(c.peer_user_id, [c.chat_id])
      } else {
        groups.add('now', key(c.title), c.chat_id)
        groups.add('now', key(c.custom_title), c.chat_id)
      }
    }
    for (const s of this.db
      .prepare('SELECT DISTINCT chat_id, title FROM chat_snapshots WHERE account_id = ?')
      .iterate(this.accountId) as IterableIterator<{ chat_id: number; title: string | null }>) {
      if (rows.has(s.chat_id)) groups.add('before', key(s.title), s.chat_id)
    }
    // Personal chats are known by their person's names.
    const people = new Tiers()
    this.addPeople(people, [...byPeer.keys()])
    for (const tier of ['now', 'before'] as const)
      for (const [name, ids] of people[tier]) for (const u of ids) for (const c of byPeer.get(u) ?? []) privates.add(tier, name, c)
    this.chats = { privates, groups, rows }
    return this.chats
  }

  /** Add the current, custom and earlier names of `userIds` to `t`. */
  private addPeople(t: Tiers, userIds: number[]): void {
    const user = this.db.prepare('SELECT first_name, last_name, custom_name FROM users WHERE user_id = ?')
    const snaps = this.db.prepare("SELECT DISTINCT first_name, last_name FROM user_snapshots WHERE user_id = ? AND user_type <> 'deleted'")
    for (const id of userIds) {
      const u = user.get(id) as { first_name: string | null; last_name: string | null; custom_name: string | null } | undefined
      if (u) {
        t.add('now', key(u.first_name, u.last_name), id)
        t.add('now', key(u.custom_name), id)
      }
      for (const s of snaps.iterate(id) as IterableIterator<{ first_name: string | null; last_name: string | null }>) t.add('before', key(s.first_name, s.last_name), id)
    }
  }
}
