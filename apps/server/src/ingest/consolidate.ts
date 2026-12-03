import type { ChatKind } from '@safetygram/shared'
import { combineMessageMedia } from '../media/repair.ts'
import { type DB, tx } from '../db/db.ts'
import { SYNTHETIC_CHAT_BASE, SYNTHETIC_USER_BASE } from '../import/util.ts'
import { normalizeName, normalizeText, now, similarNames } from '../util.ts'
import { BackupGaps } from './backup-gaps.ts'
import { type MergeEngine, messageFingerprint } from './merge.ts'

/**
 * A group an import made up that looks like a private chat: the account and
 * one other person (under one or more similar names) are the only people in
 * it, and the other person sent at least MIN_PEER_MESSAGES messages.
 */
export interface LikelyPrivate {
  accountId: number
  chatId: number
  title: string | null
  messageCount: number
  lastMessageAt: number | null
  /** Messages sent by the account. */
  ownMessages: number
  /** The other person (the record to keep). */
  peerUserId: number
  /** Other records of the other person (similar names), merged into the peer. */
  alsoAs: number[]
  /** The private chat with the peer, if there is one: the messages move into it. */
  privateChatId: number | null
}

/** Messages (not service messages) the other person must have sent for a group to look like a private chat. */
export const MIN_PEER_MESSAGES = 3

/** A merge or rename the data doesn't allow (shown to the user as is). */
export class ConsolidateError extends Error {}

/** Made-up ids for people and chats a backup names but doesn't identify (HTML exports). */
export const isSyntheticUser = (userId: number): boolean => userId >= SYNTHETIC_USER_BASE
export const isSyntheticChat = (chatId: number): boolean => chatId <= SYNTHETIC_CHAT_BASE || isSyntheticUser(chatId)

const PERSONAL = new Set<ChatKind>(['private', 'secret', 'bot'])

interface UserRow {
  user_id: number
  first_seen_at: number
  is_contact: number
  first_name: string | null
  last_name: string | null
  username: string | null
  phone: string | null
  bio: string | null
  photo_media_id: number | null
  deleted_at: number | null
  last_active_at: number | null
  custom_name: string | null
}

interface ChatRow {
  account_id: number
  chat_id: number
  kind: ChatKind
  peer_user_id: number | null
  title: string | null
  custom_title: string | null
  photo_media_id: number | null
  first_seen_at: number
  last_message_at: number | null
  message_count: number
  wiped_at: number | null
  kept_group_at: number | null
}

interface MsgRow {
  id: number
  message_id: number | null
  date: number
  sender_user_id: number | null
  sender_chat_id: number | null
  text: string | null
  kind: string
}

export interface ClearImportedResult {
  /** Messages removed (or that would be). */
  messages: number
  chatsRemoved: number
  /** People that had been merged into this one, now separate again. */
  unmerged: number
  /** Nothing was left of the person, so their record went too. */
  personRemoved: boolean
  /** The backups the removed messages came from. */
  sources: { id: number; label: string | null; path: string | null; kind: string; messages: number }[]
}

export interface ChatMergePlan {
  keep: { accountId: number; chatId: number }
  drop: { accountId: number; chatId: number }
  /** Why `keep` was chosen. */
  reason: string
  /** The other direction is not allowed (the dropped chat is the one Telegram still updates). */
  fixed: boolean
}

/**
 * User-requested clean-ups: naming people, merging two records of the same
 * person, merging two copies of the same chat. Merges leave an alias, so data
 * arriving later under the old id (re-imports, live updates) lands in the
 * merged record instead of recreating the old one.
 */
export class Consolidator {
  private readonly db: DB
  private readonly merge: MergeEngine
  private readonly clock: () => number

  constructor(db: DB, merge: MergeEngine, clock: () => number = now) {
    this.db = db
    this.merge = merge
    this.clock = clock
  }

  // ------------------------------------------------------------------ users

  /** Set (or clear, with null/'') the name shown for a person. */
  renameUser(userId: number, name: string | null): void {
    const id = this.merge.userId(userId)
    const clean = name?.replace(/\s+/g, ' ').trim() || null
    if (clean && clean.length > 128) throw new ConsolidateError('Name is too long')
    const r = this.db.prepare('UPDATE users SET custom_name = ? WHERE user_id = ?').run(clean, id)
    if (r.changes === 0) throw new ConsolidateError(`Person ${userId} not found`)
  }

  /** Set or clear the name shown for a group or channel (personal chats show their person's name: rename the person). */
  renameChat(accountId: number, chatId: number, name: string | null): void {
    const c = this.chat(accountId, this.merge.chatId(accountId, chatId))
    if (!c) throw new ConsolidateError('Chat not found')
    if (PERSONAL.has(c.kind)) throw new ConsolidateError('Personal chats use the person’s name. Rename the person instead.')
    const clean = name?.replace(/\s+/g, ' ').trim() || null
    if (clean && clean.length > 128) throw new ConsolidateError('Name is too long')
    this.db.prepare('UPDATE chats SET custom_title = ? WHERE account_id = ? AND chat_id = ?').run(clean, accountId, c.chat_id)
  }

  /** The account's own Telegram user id (null if it never logged in). */
  ownerOf(accountId: number): number | null {
    const r = this.db.prepare('SELECT tg_user_id FROM accounts WHERE account_id = ?').get(accountId) as { tg_user_id: number | null } | undefined
    return r?.tg_user_id ?? null
  }

  /**
   * Does this personal chat have messages from someone who is neither its
   * person nor the account? Then an import couldn't tell who the account owner
   * was (their messages got a placeholder sender and show as received).
   */
  needsOwner(accountId: number, chatId: number): boolean {
    const c = this.chat(accountId, this.merge.chatId(accountId, chatId))
    if (!c) return false
    if (this.maybePersonal(c)) return true
    if (!PERSONAL.has(c.kind)) return false
    const owner = this.ownerOf(accountId)
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM messages WHERE account_id = ? AND chat_id = ? AND sender_user_id IS NOT NULL
             AND sender_user_id IS NOT ? AND sender_user_id IS NOT ? AND is_outgoing = 0 LIMIT 1`,
        )
        .get(accountId, c.chat_id, c.peer_user_id, owner),
    )
  }

  /**
   * A group an import made up, with a few senders and none of them the
   * account: likely a personal chat whose owner the import couldn't tell
   * (then every name looks like another member).
   */
  private maybePersonal(c: ChatRow): boolean {
    if (c.kind !== 'basic_group' || !isSyntheticChat(c.chat_id)) return false
    const r = this.db
      .prepare('SELECT count(DISTINCT sender_user_id) AS senders, sum(is_outgoing) AS out FROM messages WHERE account_id = ? AND chat_id = ?')
      .get(c.account_id, c.chat_id) as { senders: number; out: number | null }
    return !r.out && r.senders >= 2 && r.senders <= 6
  }

  /** Who sent messages in a chat, most messages first. */
  chatSenders(accountId: number, chatId: number): { userId: number; messageCount: number; outgoingCount: number; isOwner: boolean; isPeer: boolean; samples: string[] }[] {
    const c = this.chat(accountId, this.merge.chatId(accountId, chatId))
    if (!c) throw new ConsolidateError('Chat not found')
    const owner = this.ownerOf(accountId)
    const rows = this.db
      .prepare(
        `SELECT sender_user_id AS id, count(*) AS n, sum(is_outgoing) AS out FROM messages
         WHERE account_id = ? AND chat_id = ? AND sender_user_id IS NOT NULL GROUP BY sender_user_id ORDER BY n DESC LIMIT 2000`,
      )
      .all(accountId, c.chat_id) as { id: number; n: number; out: number }[]
    const samples = this.db.prepare(
      `SELECT text FROM messages WHERE account_id = ? AND chat_id = ? AND sender_user_id = ? AND text IS NOT NULL AND text <> ''
       ORDER BY date DESC LIMIT 3`,
    )
    return rows.map((r) => ({
      userId: r.id,
      messageCount: r.n,
      outgoingCount: r.out,
      isOwner: r.id === owner,
      isPeer: r.id === c.peer_user_id,
      samples: (samples.all(accountId, c.chat_id, r.id) as { text: string }[]).map((s) => (s.text.length > 120 ? `${s.text.slice(0, 117)}…` : s.text)),
    }))
  }

  /**
   * The people `userIds` in this chat are the account owner (as an import
   * that couldn't tell left them): their messages here become the account's
   * own, sent by it. Placeholders an import made for them are merged into the
   * account's person, so their messages elsewhere follow, and importing the
   * backup again keeps it so.
   */
  markOwner(accountId: number, chatId: number, userIds: number[]): { messages: number; merged: number; personal: boolean } {
    const c = this.chat(accountId, this.merge.chatId(accountId, chatId))
    if (!c) throw new ConsolidateError('Chat not found')
    const owner = this.ownerOf(accountId)
    const ids = [...new Set(userIds.map((u) => this.merge.userId(u)))].filter((u) => u !== owner)
    if (!ids.length) return { messages: 0, merged: 0, personal: false }
    if (c.peer_user_id !== null && ids.includes(c.peer_user_id)) throw new ConsolidateError('That is the other person in this chat and cannot also be you')
    const r = tx(this.db, () => {
      let messages = 0
      const rows = this.db.prepare('SELECT id, date, text, kind FROM messages WHERE account_id = ? AND chat_id = ? AND sender_user_id = ?')
      const set = this.db.prepare('UPDATE messages SET sender_user_id = ?, is_outgoing = 1, fingerprint = ? WHERE id = ?')
      for (const u of ids) {
        for (const m of rows.all(accountId, c.chat_id, u) as { id: number; date: number; text: string | null; kind: string }[]) {
          const sender = owner ?? u
          set.run(sender, messageFingerprint(c.chat_id, m.date, sender, m.text, m.kind), m.id)
          messages++
        }
      }
      let merged = 0
      if (owner !== null && this.user(owner)) {
        for (const u of ids) {
          const who = this.user(u)
          if (who && this.canMergeAway(who)) {
            this.mergeUsers(u, owner)
            merged++
          }
        }
        // The account's own messages are always sent by it.
        this.db.prepare('UPDATE messages SET is_outgoing = 1 WHERE account_id = ? AND sender_user_id = ? AND is_outgoing = 0').run(accountId, owner)
      }
      // A made-up group with one other person left: it is a personal chat with them.
      let personal = false
      if (this.maybePersonalAfter(c)) {
        const others = this.db
          .prepare('SELECT DISTINCT sender_user_id AS id FROM messages WHERE account_id = ? AND chat_id = ? AND is_outgoing = 0 AND sender_user_id IS NOT NULL')
          .all(accountId, c.chat_id) as { id: number }[]
        if (others.length === 1) {
          this.db.prepare("UPDATE chats SET kind = 'private', peer_user_id = ? WHERE account_id = ? AND chat_id = ?").run(others[0]!.id, accountId, c.chat_id)
          personal = true
        }
      }
      return { messages, merged, personal }
    })
    this.merge.reloadAliases()
    return r
  }

  /**
   * A group an import made up (an HTML export without its chat list doesn't
   * say whether a chat is private) that a backup says is the private chat
   * with `peerUserId`. The group becomes that chat and is merged into
   * `intoChatId`. Placeholders made for the person in the group (senders
   * named like the chat, like the person, or as in `names`) are merged into
   * them. Does nothing unless `chatId` is still a made-up group.
   */
  placeholderToPrivate(
    accountId: number,
    chatId: number,
    peerUserId: number,
    intoChatId: number,
    names: string[] = [],
  ): { converted: boolean; people: number; merged: boolean } {
    const c = this.chat(accountId, this.merge.chatId(accountId, chatId))
    const peer = this.user(this.merge.userId(peerUserId))
    if (!c || !peer || c.kind !== 'basic_group' || !isSyntheticChat(c.chat_id)) return { converted: false, people: 0, merged: false }
    const owner = this.ownerOf(accountId)
    const r = tx(this.db, () => {
      this.db.prepare("UPDATE chats SET kind = 'private', peer_user_id = ?, title = NULL WHERE account_id = ? AND chat_id = ?").run(peer.user_id, accountId, c.chat_id)
      const theirs = new Set(
        [c.title, [peer.first_name, peer.last_name].filter(Boolean).join(' '), peer.custom_name, ...names].map((n) => normalizeName(n ?? '')).filter(Boolean),
      )
      const senders = this.db
        .prepare('SELECT DISTINCT sender_user_id AS id FROM messages WHERE account_id = ? AND chat_id = ? AND is_outgoing = 0 AND sender_user_id IS NOT NULL')
        .all(accountId, c.chat_id) as { id: number }[]
      let people = 0
      for (const { id } of senders) {
        if (id === peer.user_id || id === owner || !isSyntheticUser(id)) continue
        const u = this.user(id)
        if (!u || !theirs.has(normalizeName([u.first_name, u.last_name].filter(Boolean).join(' ')))) continue
        this.mergeUsers(id, peer.user_id)
        people++
      }
      const into = this.chat(accountId, this.merge.chatId(accountId, intoChatId))
      if (!into || into.chat_id === c.chat_id) return { people, merged: false }
      this.mergeChatsNow(this.planChatMerge(accountId, c.chat_id, into.chat_id, into.chat_id))
      return { people, merged: true }
    })
    this.merge.reloadAliases()
    return { converted: true, ...r }
  }

  /**
   * A private chat an import made up, with a made-up person, that a backup
   * says is a group or channel: it becomes one. Does nothing unless `chatId`
   * is still such a chat.
   */
  placeholderToGroup(accountId: number, chatId: number, kind: 'basic_group' | 'channel', title: string): boolean {
    const c = this.chat(accountId, this.merge.chatId(accountId, chatId))
    if (!c || (c.kind !== 'private' && c.kind !== 'bot') || !isSyntheticUser(c.chat_id) || c.peer_user_id === null || !isSyntheticUser(c.peer_user_id)) return false
    this.db.prepare('UPDATE chats SET kind = ?, peer_user_id = NULL, title = ? WHERE account_id = ? AND chat_id = ?').run(kind, title, accountId, c.chat_id)
    return true
  }

  /** Groups an import made up that look like private chats (see LikelyPrivate). Reads every such group. */
  likelyPrivateGroups(): LikelyPrivate[] {
    const chats = this.db.prepare("SELECT account_id, chat_id FROM chats WHERE kind = 'basic_group' AND kept_group_at IS NULL").all() as {
      account_id: number
      chat_id: number
    }[]
    return chats
      .filter((c) => isSyntheticChat(c.chat_id))
      .map((c) => this.likelyPrivate(c.account_id, c.chat_id))
      .filter((x): x is LikelyPrivate => x !== null)
      .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
  }

  likelyPrivate(accountId: number, chatId: number): LikelyPrivate | null {
    const c = this.chat(accountId, this.merge.chatId(accountId, chatId))
    if (!c || c.kind !== 'basic_group' || !isSyntheticChat(c.chat_id) || c.kept_group_at !== null) return null
    // A Telegram group merged into it: a real group.
    const aliases = this.db.prepare('SELECT from_chat_id AS id FROM chat_aliases WHERE account_id = ? AND to_chat_id = ?').all(accountId, c.chat_id) as { id: number }[]
    if (aliases.some((a) => !isSyntheticChat(a.id))) return null
    const owner = this.ownerOf(accountId)
    const senders = this.db
      .prepare(
        `SELECT sender_user_id AS id, count(*) AS n, sum(kind <> 'service') AS said, max(is_outgoing) AS out FROM messages
         WHERE account_id = ? AND chat_id = ? AND sender_user_id IS NOT NULL GROUP BY sender_user_id`,
      )
      .all(accountId, c.chat_id) as { id: number; n: number; said: number; out: number }[]
    const isMe = (s: { id: number; out: number }) => s.id === owner || s.out === 1
    const me = senders.filter(isMe)
    if (!me.length) return null
    const others = senders.filter((s) => !isMe(s)).sort((a, b) => b.n - a.n)
    // Only the account speaking says nothing about who else is in it.
    if (others.reduce((t, s) => t + s.said, 0) < MIN_PEER_MESSAGES) return null
    const users = new Map(others.map((s) => [s.id, this.user(s.id)]))
    const namesOf = (id: number) => {
      const u = users.get(id)
      return u ? [[u.first_name, u.last_name].filter(Boolean).join(' '), u.custom_name ?? ''].filter(Boolean) : []
    }
    // One person: every name linked to the first through similar names.
    const linked = new Set(others.slice(0, 1).map((s) => s.id))
    for (let grew = true; grew; ) {
      grew = false
      for (const s of others) {
        if (linked.has(s.id)) continue
        if ([...linked].some((l) => namesOf(l).some((a) => namesOf(s.id).some((b) => similarNames(a, b))))) {
          linked.add(s.id)
          grew = true
        }
      }
    }
    if (linked.size !== others.length) return null
    // Telegram accounts that are not deleted are separate people.
    const real = others.filter((s) => {
      const u = users.get(s.id)
      return u && !this.canMergeAway(u)
    })
    if (real.length > 1) return null
    // Keep the Telegram account, else the record named like the chat, else the one with the most messages.
    const titled = others.find((s) => namesOf(s.id).some((n) => normalizeName(n) === normalizeName(c.title ?? '')))
    const peer = real[0] ?? titled ?? others[0]!
    const privateChat = this.db
      .prepare("SELECT chat_id FROM chats WHERE account_id = ? AND peer_user_id = ? AND kind = 'private' ORDER BY last_message_at DESC LIMIT 1")
      .get(accountId, peer.id) as { chat_id: number } | undefined
    return {
      accountId,
      chatId: c.chat_id,
      title: c.title,
      messageCount: c.message_count,
      lastMessageAt: c.last_message_at,
      ownMessages: me.reduce((t, s) => t + s.n, 0),
      peerUserId: peer.id,
      alsoAs: others.filter((s) => s.id !== peer.id).map((s) => s.id),
      privateChatId: privateChat?.chat_id ?? null,
    }
  }

  /**
   * Make a group that looks like a private chat (see likelyPrivate) the
   * private chat with the other person: merged into their private chat, or
   * made one. Their other records here are merged into them.
   */
  groupToPrivate(accountId: number, chatId: number): { chatId: number; peerUserId: number; people: number } {
    const lp = this.likelyPrivate(accountId, chatId)
    if (!lp) throw new ConsolidateError('This chat is not a group from an import with only you and one other person in it')
    const r = tx(this.db, () => {
      const source =
        (
          this.db
            .prepare('SELECT s.source_id FROM message_sources s JOIN messages m ON m.id = s.message_rowid WHERE m.account_id = ? AND m.chat_id = ? LIMIT 1')
            .get(accountId, lp.chatId) as { source_id: number } | undefined
        )?.source_id ?? this.merge.liveSource(accountId)
      const peer = lp.peerUserId
      let into = lp.privateChatId
      if (into === null) {
        // A private chat's id is the person's id.
        this.merge.observeChat(accountId, source, { chatId: peer, kind: 'private', peerUserId: peer })
        into = this.merge.chatId(accountId, peer)
      }
      const names = [peer, ...lp.alsoAs].flatMap((id) => {
        const u = this.user(id)
        return u ? [[u.first_name, u.last_name].filter(Boolean).join(' '), u.custom_name ?? ''].filter(Boolean) : []
      })
      let { people } = this.placeholderToPrivate(accountId, lp.chatId, peer, into, names)
      for (const u of lp.alsoAs) {
        const id = this.merge.userId(u)
        const who = id === peer ? undefined : this.user(id)
        if (who && this.canMergeAway(who)) {
          this.mergeUsers(id, peer)
          people++
        }
      }
      return { chatId: this.merge.chatId(accountId, into), peerUserId: peer, people }
    })
    this.merge.reloadAliases()
    return r
  }

  /** "Keep as group": a group an import made up is not suggested as a private chat again. */
  keepGroup(accountId: number, chatId: number): void {
    const c = this.chat(accountId, this.merge.chatId(accountId, chatId))
    if (!c) throw new ConsolidateError('Chat not found')
    this.db.prepare('UPDATE chats SET kept_group_at = ? WHERE account_id = ? AND chat_id = ?').run(this.clock(), accountId, c.chat_id)
  }

  private maybePersonalAfter(c: ChatRow): boolean {
    return c.kind === 'basic_group' && isSyntheticChat(c.chat_id)
  }

  /** Can `userId` be merged into someone else? Only records that can't be updated by Telegram any more. */
  canMergeAway(u: Pick<UserRow, 'user_id' | 'deleted_at' | 'first_name' | 'last_name' | 'username'>): boolean {
    return u.deleted_at !== null || isSyntheticUser(u.user_id) || !(u.first_name || u.last_name || u.username)
  }

  /**
   * Merge person `fromId` (a deleted account, or a placeholder from an import)
   * into `intoId`. Their messages, history and personal chats move over; the
   * merged person keeps `intoId`'s identity, with gaps filled from `fromId`.
   */
  mergeUsers(fromId: number, intoId: number): { chatsMerged: number; messagesMoved: number } {
    const from = this.user(this.merge.userId(fromId))
    const into = this.user(this.merge.userId(intoId))
    if (!from) throw new ConsolidateError(`Person ${fromId} not found`)
    if (!into) throw new ConsolidateError(`Person ${intoId} not found`)
    if (from.user_id === into.user_id) throw new ConsolidateError('That is the same person')
    if (!this.canMergeAway(from)) {
      throw new ConsolidateError('Only a deleted account or a person created by an import can be merged into someone else')
    }
    const result = tx(this.db, () => {
      // Messages they sent (in groups too). First, so a chat merge below sees
      // both copies of a message with the same sender and keeps one.
      const sent = this.db
        .prepare('SELECT id, account_id, chat_id, date, text, kind FROM messages WHERE sender_user_id = ?')
        .all(from.user_id) as { id: number; account_id: number; chat_id: number; date: number; text: string | null; kind: string }[]
      const setSender = this.db.prepare('UPDATE messages SET sender_user_id = ?, fingerprint = ? WHERE id = ?')
      for (const m of sent) setSender.run(into.user_id, messageFingerprint(m.chat_id, m.date, into.user_id, m.text, m.kind), m.id)
      // Merged into an account's own person: in that account, those messages were sent by you.
      this.db
        .prepare('UPDATE messages SET is_outgoing = 1 WHERE sender_user_id = ? AND is_outgoing = 0 AND account_id IN (SELECT account_id FROM accounts WHERE tg_user_id = ?)')
        .run(into.user_id, into.user_id)

      let chatsMerged = 0
      // Personal chats: merge into the other person's chat in the same account, or just re-point.
      const chats = this.db
        .prepare(`SELECT * FROM chats WHERE peer_user_id = ? AND kind IN ('private', 'secret', 'bot')`)
        .all(from.user_id) as ChatRow[]
      for (const c of chats) {
        const other = this.db
          .prepare(`SELECT * FROM chats WHERE account_id = ? AND peer_user_id = ? AND kind = ? ORDER BY last_message_at DESC LIMIT 1`)
          .get(c.account_id, into.user_id, c.kind) as ChatRow | undefined
        this.db.prepare('UPDATE chats SET peer_user_id = ? WHERE account_id = ? AND chat_id = ?').run(into.user_id, c.account_id, c.chat_id)
        if (other) {
          const plan = this.planChatMerge(c.account_id, c.chat_id, other.chat_id, other.chat_id)
          this.mergeChatsNow(plan)
          chatsMerged++
        }
      }

      // Name history (not the "deleted" marker: the merged person isn't deleted because the old record was).
      const snaps = this.db
        .prepare("SELECT * FROM user_snapshots WHERE user_id = ? AND user_type <> 'deleted'")
        .all(from.user_id) as { account_id: number; observed_at: number }[]
      const taken = this.db.prepare('SELECT 1 FROM user_snapshots WHERE user_id = ? AND account_id = ? AND observed_at = ?')
      const move = this.db.prepare('UPDATE user_snapshots SET user_id = ?, observed_at = ? WHERE user_id = ? AND account_id = ? AND observed_at = ?')
      for (const s of snaps) {
        let at = s.observed_at
        while (taken.get(into.user_id, s.account_id, at)) at++
        move.run(into.user_id, at, from.user_id, s.account_id, s.observed_at)
      }
      this.db.prepare('DELETE FROM user_snapshots WHERE user_id = ?').run(from.user_id)
      this.db.prepare('UPDATE events SET user_id = ? WHERE user_id = ?').run(into.user_id, from.user_id)

      // A group an import made of a two-person chat (an HTML export doesn't say
      // which it is), named after this person, with only them and the account
      // in it: it is the personal chat with them.
      const called = new Set(
        [
          [from.first_name, from.last_name],
          [from.custom_name],
          [into.first_name, into.last_name],
          [into.custom_name],
          ...(
            this.db.prepare('SELECT DISTINCT first_name, last_name FROM user_snapshots WHERE user_id = ?').all(into.user_id) as {
              first_name: string | null
              last_name: string | null
            }[]
          ).map((n) => [n.first_name, n.last_name]),
        ]
          .map((parts) => normalizeName(parts.filter(Boolean).join(' ')))
          .filter(Boolean),
      )
      for (const key of new Set(sent.map((m) => `${m.account_id}:${m.chat_id}`))) {
        const [accountId, chatId] = key.split(':').map(Number) as [number, number]
        const c = this.chat(accountId, chatId)
        if (!c || c.kind !== 'basic_group' || !isSyntheticChat(c.chat_id) || !called.has(normalizeName(c.title ?? ''))) continue
        if (into.user_id === this.ownerOf(accountId)) continue
        const others = this.db
          .prepare('SELECT DISTINCT sender_user_id AS id FROM messages WHERE account_id = ? AND chat_id = ? AND is_outgoing = 0 AND sender_user_id IS NOT NULL')
          .all(accountId, c.chat_id) as { id: number }[]
        if (others.length !== 1 || others[0]!.id !== into.user_id) continue
        const other = this.db
          .prepare(`SELECT * FROM chats WHERE account_id = ? AND peer_user_id = ? AND kind = 'private' ORDER BY last_message_at DESC LIMIT 1`)
          .get(accountId, into.user_id) as ChatRow | undefined
        this.db.prepare("UPDATE chats SET kind = 'private', peer_user_id = ?, title = NULL WHERE account_id = ? AND chat_id = ?").run(into.user_id, accountId, c.chat_id)
        if (other) {
          this.mergeChatsNow(this.planChatMerge(accountId, c.chat_id, other.chat_id, other.chat_id))
          chatsMerged++
        }
      }

      // Identity: keep `into`'s, fill what it lacks.
      const intoNamed = Boolean(into.first_name || into.last_name)
      this.db
        .prepare(
          `UPDATE users SET
             first_name = CASE WHEN ? THEN first_name ELSE ? END,
             last_name = CASE WHEN ? THEN last_name ELSE ? END,
             username = coalesce(username, ?),
             phone = coalesce(phone, ?),
             bio = coalesce(bio, ?),
             photo_media_id = coalesce(photo_media_id, ?),
             custom_name = coalesce(custom_name, CASE WHEN ? THEN NULL ELSE ? END),
             is_contact = max(is_contact, ?),
             first_seen_at = min(first_seen_at, ?),
             last_active_at = max(coalesce(last_active_at, 0), coalesce(?, 0))
           WHERE user_id = ?`,
        )
        .run(
          intoNamed ? 1 : 0,
          from.first_name,
          intoNamed ? 1 : 0,
          from.last_name,
          from.username,
          from.phone,
          from.bio,
          from.photo_media_id,
          intoNamed ? 1 : 0,
          from.custom_name,
          from.is_contact,
          from.first_seen_at,
          from.last_active_at,
          into.user_id,
        )
      this.db.prepare('UPDATE users SET last_active_at = NULL WHERE user_id = ? AND last_active_at = 0').run(into.user_id)
      this.db.prepare('DELETE FROM users WHERE user_id = ?').run(from.user_id)
      const at = this.clock()
      this.db.prepare('UPDATE user_aliases SET to_user_id = ? WHERE to_user_id = ?').run(into.user_id, from.user_id)
      this.db.prepare('INSERT OR REPLACE INTO user_aliases (from_user_id, to_user_id, merged_at) VALUES (?, ?, ?)').run(from.user_id, into.user_id, at)
      return { chatsMerged, messagesMoved: sent.length }
    })
    this.merge.reloadAliases()
    return result
  }

  /**
   * Undo what imports put on a person, so the backups can be imported again
   * cleanly (after a wrong merge, or an import that lumped several people
   * together). In their personal chats, every message no live log has is
   * removed; merges into them are forgotten, so a re-import puts each merged
   * person's data back under their own id; name history from imports goes too
   * (the re-import restores it). Messages they sent in groups stay. Returns the
   * backups that had messages here: import those again.
   */
  clearImported(userId: number, opts: { dryRun?: boolean } = {}): ClearImportedResult {
    const p = this.user(this.merge.userId(userId))
    if (!p) throw new ConsolidateError(`Person ${userId} not found`)
    const run = (): ClearImportedResult => {
      const chats = this.db
        .prepare(`SELECT account_id, chat_id FROM chats WHERE peer_user_id = ? AND kind IN ('private', 'secret', 'bot')`)
        .all(p.user_id) as { account_id: number; chat_id: number }[]
      const imported = `m.account_id = ? AND m.chat_id = ?
        AND NOT EXISTS (SELECT 1 FROM message_sources ms JOIN sources s ON s.id = ms.source_id WHERE ms.message_rowid = m.id AND s.kind = 'live')`
      const sources = new Map<number, { id: number; label: string | null; path: string | null; kind: string; messages: number }>()
      let messages = 0
      let chatsRemoved = 0
      for (const c of chats) {
        for (const r of this.db
          .prepare(
            `SELECT s.id, s.label, s.path, s.kind, count(*) AS n FROM messages m JOIN message_sources ms ON ms.message_rowid = m.id JOIN sources s ON s.id = ms.source_id
             WHERE ${imported} GROUP BY s.id`,
          )
          .all(c.account_id, c.chat_id) as { id: number; label: string | null; path: string | null; kind: string; n: number }[]) {
          const e = sources.get(r.id) ?? { id: r.id, label: r.label, path: r.path, kind: r.kind, messages: 0 }
          e.messages += r.n
          sources.set(r.id, e)
        }
        const ids = (this.db.prepare(`SELECT m.id FROM messages m WHERE ${imported}`).all(c.account_id, c.chat_id) as { id: number }[]).map((r) => r.id)
        messages += ids.length
        if (opts.dryRun) continue
        for (const id of ids) {
          this.db.prepare('DELETE FROM message_versions WHERE message_rowid = ?').run(id)
          this.db.prepare('DELETE FROM message_media WHERE message_rowid = ?').run(id)
          this.db.prepare('DELETE FROM message_sources WHERE message_rowid = ?').run(id)
          this.db.prepare('DELETE FROM messages WHERE id = ?').run(id)
        }
        this.db.prepare('DELETE FROM chat_aliases WHERE account_id = ? AND to_chat_id = ?').run(c.account_id, c.chat_id)
        if (this.db.prepare('SELECT 1 FROM messages WHERE account_id = ? AND chat_id = ? LIMIT 1').get(c.account_id, c.chat_id)) {
          this.db
            .prepare(
              `UPDATE chats SET
                 message_count = (SELECT count(*) FROM messages m WHERE m.account_id = chats.account_id AND m.chat_id = chats.chat_id),
                 deleted_count = (SELECT count(*) FROM messages m WHERE m.account_id = chats.account_id AND m.chat_id = chats.chat_id AND m.deleted_at IS NOT NULL),
                 last_message_at = (SELECT max(m.date) FROM messages m WHERE m.account_id = chats.account_id AND m.chat_id = chats.chat_id)
               WHERE account_id = ? AND chat_id = ?`,
            )
            .run(c.account_id, c.chat_id)
        } else {
          this.db.prepare('DELETE FROM chat_snapshots WHERE account_id = ? AND chat_id = ?').run(c.account_id, c.chat_id)
          this.db.prepare('DELETE FROM chat_policies WHERE account_id = ? AND chat_id = ?').run(c.account_id, c.chat_id)
          this.db.prepare('DELETE FROM chats WHERE account_id = ? AND chat_id = ?').run(c.account_id, c.chat_id)
          chatsRemoved++
        }
      }
      const unmerged = (this.db.prepare('SELECT count(*) AS n FROM user_aliases WHERE to_user_id = ?').get(p.user_id) as { n: number }).n
      let personRemoved = false
      if (!opts.dryRun) {
        this.db.prepare('DELETE FROM user_aliases WHERE to_user_id = ?').run(p.user_id)
        this.db
          .prepare("DELETE FROM user_snapshots WHERE user_id = ? AND source_id IN (SELECT id FROM sources WHERE kind <> 'live')")
          .run(p.user_id)
        const left =
          this.db.prepare('SELECT 1 FROM messages WHERE sender_user_id = ? LIMIT 1').get(p.user_id) ||
          this.db.prepare('SELECT 1 FROM chats WHERE peer_user_id = ? LIMIT 1').get(p.user_id) ||
          this.db.prepare('SELECT 1 FROM user_snapshots WHERE user_id = ? LIMIT 1').get(p.user_id)
        if (!left) {
          this.db.prepare('DELETE FROM merge_dismissals WHERE user_a = ? OR user_b = ?').run(p.user_id, p.user_id)
          this.db.prepare('DELETE FROM users WHERE user_id = ?').run(p.user_id)
          personRemoved = true
        }
      }
      return { messages, chatsRemoved, unmerged, personRemoved, sources: [...sources.values()].sort((a, b) => a.id - b.id) }
    }
    if (opts.dryRun) return run()
    const r = tx(this.db, run)
    this.merge.reloadAliases()
    return r
  }

  private user(userId: number): UserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId) as UserRow | undefined
  }

  // ------------------------------------------------------------------ chats

  /**
   * Which of two chats to keep. The chat Telegram still sends updates for
   * (live-logged, real id) is kept; otherwise the one with the newest message.
   * `prefer` asks for a specific one, honoured unless that would drop the live chat.
   */
  planChatMerge(accountId: number, a: number, b: number, prefer?: number): ChatMergePlan {
    const ca = this.chat(accountId, this.merge.chatId(accountId, a))
    const cb = this.chat(accountId, this.merge.chatId(accountId, b))
    if (!ca || !cb) throw new ConsolidateError('Chat not found')
    if (ca.chat_id === cb.chat_id) throw new ConsolidateError('That is the same chat')
    const live = this.db.prepare("SELECT id FROM sources WHERE account_id = ? AND kind = 'live'").get(accountId) as { id: number } | undefined
    const hasLive = (c: ChatRow) =>
      Boolean(
        live &&
          this.db
            .prepare(
              `SELECT 1 FROM messages m JOIN message_sources s ON s.message_rowid = m.id AND s.source_id = ?
               WHERE m.account_id = ? AND m.chat_id = ? LIMIT 1`,
            )
            .get(live.id, accountId, c.chat_id),
      )
    const la = hasLive(ca)
    const lb = hasLive(cb)
    const sa = isSyntheticChat(ca.chat_id)
    const sb = isSyntheticChat(cb.chat_id)
    let keep: ChatRow
    let reason: string
    let fixed = false
    if (la !== lb) {
      keep = la ? ca : cb
      reason = 'it is logged live from Telegram'
      fixed = true
    } else if (sa !== sb) {
      keep = sa ? cb : ca
      reason = 'it has a Telegram chat ID (the other chat’s ID was created by an import)'
    } else {
      keep = (ca.last_message_at ?? 0) >= (cb.last_message_at ?? 0) ? ca : cb
      reason = 'it has the most recent messages'
    }
    if (prefer !== undefined && !fixed) {
      const p = this.merge.chatId(accountId, prefer)
      if (p === ca.chat_id || p === cb.chat_id) {
        if (p !== keep.chat_id) reason = 'you chose it'
        keep = p === ca.chat_id ? ca : cb
      }
    }
    const drop = keep === ca ? cb : ca
    return { keep: { accountId, chatId: keep.chat_id }, drop: { accountId, chatId: drop.chat_id }, reason, fixed }
  }

  /** Merge two chats of one account (see planChatMerge for which one survives). */
  mergeChats(accountId: number, a: number, b: number, prefer?: number): ChatMergePlan & { moved: number; combined: number } {
    const plan = this.planChatMerge(accountId, a, b, prefer)
    const r = tx(this.db, () => this.mergeChatsNow(plan))
    this.merge.reloadAliases()
    return { ...plan, ...r }
  }

  private mergeChatsNow(plan: ChatMergePlan): { moved: number; combined: number } {
    const acc = plan.keep.accountId
    const keepId = plan.keep.chatId
    const dropId = plan.drop.chatId
    const keep = this.chat(acc, keepId)!
    const drop = this.chat(acc, dropId)!
    const channelLike = (k: ChatKind) => k === 'supergroup' || k === 'channel'
    // In private chats and basic groups message ids are unique per account, so
    // an id seen in both chats is the same message. Supergroups/channels number
    // their own messages, so there the date or text must agree too.
    const idsShared = !channelLike(keep.kind) && !channelLike(drop.kind)

    const rows = this.db
      .prepare('SELECT id, message_id, date, sender_user_id, sender_chat_id, text, kind FROM messages WHERE account_id = ? AND chat_id = ?')
      .all(acc, dropId) as MsgRow[]
    const byId = this.db.prepare('SELECT id, message_id, date, sender_user_id, sender_chat_id, text, kind FROM messages WHERE account_id = ? AND chat_id = ? AND message_id = ?')
    const byFp = this.db.prepare('SELECT id FROM messages WHERE account_id = ? AND chat_id = ? AND fingerprint IN (?, ?, ?) ORDER BY id LIMIT 1')
    const moveRow = this.db.prepare('UPDATE messages SET chat_id = ?, message_id = ?, fingerprint = ? WHERE id = ?')
    let moved = 0
    let combined = 0
    for (const r of rows) {
      const sender = r.sender_user_id ?? r.sender_chat_id
      let twin: number | null = null
      let messageId = r.message_id
      if (r.message_id !== null) {
        const t = byId.get(acc, keepId, r.message_id) as MsgRow | undefined
        if (t) {
          if (idsShared || sameMessage(t, r)) twin = t.id
          else messageId = null // a different message that happens to share the number
        }
      }
      if (twin === null && r.message_id === null) {
        const fps = [r.date - 1, r.date, r.date + 1].map((d) => messageFingerprint(keepId, d, sender, r.text, r.kind))
        const t = byFp.get(acc, keepId, fps[0], fps[1], fps[2]) as { id: number } | undefined
        if (t) twin = t.id
      }
      if (twin !== null) {
        this.combineMessages(twin, r.id)
        combined++
      } else {
        moveRow.run(keepId, messageId, messageFingerprint(keepId, r.date, sender, r.text, r.kind), r.id)
        moved++
      }
    }

    this.db.prepare('UPDATE messages SET reply_to_chat_id = ? WHERE account_id = ? AND reply_to_chat_id = ?').run(keepId, acc, dropId)
    this.db.prepare('UPDATE messages SET sender_chat_id = ? WHERE account_id = ? AND sender_chat_id = ?').run(keepId, acc, dropId)
    this.db.prepare('UPDATE events SET chat_id = ? WHERE account_id = ? AND chat_id = ?').run(keepId, acc, dropId)

    const snaps = this.db.prepare('SELECT observed_at FROM chat_snapshots WHERE account_id = ? AND chat_id = ?').all(acc, dropId) as {
      observed_at: number
    }[]
    const taken = this.db.prepare('SELECT 1 FROM chat_snapshots WHERE account_id = ? AND chat_id = ? AND observed_at = ?')
    for (const s of snaps) {
      let at = s.observed_at
      while (taken.get(acc, keepId, at)) at++
      this.db
        .prepare('UPDATE chat_snapshots SET chat_id = ?, observed_at = ? WHERE account_id = ? AND chat_id = ? AND observed_at = ?')
        .run(keepId, at, acc, dropId, s.observed_at)
    }
    if (!this.db.prepare('SELECT 1 FROM chat_policies WHERE account_id = ? AND chat_id = ?').get(acc, keepId)) {
      this.db.prepare('UPDATE chat_policies SET chat_id = ? WHERE account_id = ? AND chat_id = ?').run(keepId, acc, dropId)
    }
    this.db.prepare('DELETE FROM chat_policies WHERE account_id = ? AND chat_id = ?').run(acc, dropId)

    this.db
      .prepare(
        `UPDATE chats SET
           title = coalesce(title, ?), custom_title = coalesce(custom_title, ?), photo_media_id = coalesce(photo_media_id, ?), peer_user_id = coalesce(peer_user_id, ?),
           first_seen_at = min(first_seen_at, ?),
           message_count = (SELECT count(*) FROM messages m WHERE m.account_id = chats.account_id AND m.chat_id = chats.chat_id),
           deleted_count = (SELECT count(*) FROM messages m WHERE m.account_id = chats.account_id AND m.chat_id = chats.chat_id AND m.deleted_at IS NOT NULL),
           last_message_at = (SELECT max(m.date) FROM messages m WHERE m.account_id = chats.account_id AND m.chat_id = chats.chat_id)
         WHERE account_id = ? AND chat_id = ?`,
      )
      .run(PERSONAL.has(keep.kind) ? null : drop.title, PERSONAL.has(keep.kind) ? null : drop.custom_title, drop.photo_media_id, drop.peer_user_id, drop.first_seen_at, acc, keepId)
    this.db.prepare('DELETE FROM chats WHERE account_id = ? AND chat_id = ?').run(acc, dropId)
    // Backups of the two chats can now be compared with each other.
    new BackupGaps(this.db).recheckChat(acc, keepId)

    const at = this.clock()
    this.db.prepare('UPDATE chat_aliases SET to_chat_id = ? WHERE account_id = ? AND to_chat_id = ?').run(keepId, acc, dropId)
    this.db
      .prepare('INSERT OR REPLACE INTO chat_aliases (account_id, from_chat_id, to_chat_id, merged_at) VALUES (?, ?, ?, ?)')
      .run(acc, dropId, keepId, at)
    return { moved, combined }
  }

  /**
   * Whether one message recorded twice is deleted. Deleted in both: the
   * earlier deletion. Deleted in one only: not deleted, unless every source of
   * the other copy is older than the deletion (a backup made before it).
   */
  private combinedDeletion(a: number, b: number): { at: number; how: string | null } | null {
    const get = this.db.prepare('SELECT id, deleted_at, deleted_how FROM messages WHERE id = ?')
    const ra = get.get(a) as { id: number; deleted_at: number | null; deleted_how: string | null }
    const rb = get.get(b) as typeof ra
    if (ra.deleted_at === null && rb.deleted_at === null) return null
    if (ra.deleted_at !== null && rb.deleted_at !== null) {
      const first = rb.deleted_at < ra.deleted_at ? rb : ra
      return { at: first.deleted_at!, how: first.deleted_how }
    }
    const [dead, alive] = ra.deleted_at !== null ? [ra, rb] : [rb, ra]
    if (new BackupGaps(this.db).lastSeen(alive.id) * 1000 >= dead.deleted_at!) return null
    return { at: dead.deleted_at!, how: dead.deleted_how }
  }

  /** Fold message row `dropId` into `keepId` (the same message, recorded twice), then delete it. */
  private combineMessages(keepId: number, dropId: number): void {
    const d = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(dropId) as Record<string, unknown>
    const deleted = this.combinedDeletion(keepId, dropId)
    this.db
      .prepare(
        `UPDATE messages SET
           message_id = coalesce(message_id, ?),
           sender_user_id = coalesce(sender_user_id, ?),
           sender_chat_id = coalesce(sender_chat_id, ?),
           reply_to_chat_id = coalesce(reply_to_chat_id, ?),
           reply_to_message_id = coalesce(reply_to_message_id, ?),
           media_album_id = coalesce(media_album_id, ?),
           forward_json = coalesce(forward_json, ?),
           extra_json = coalesce(extra_json, ?),
           raw = coalesce(raw, ?),
           present_at = max(coalesce(present_at, 0), coalesce(?, 0)),
           deleted_how = ?,
           deleted_at = ?
         WHERE id = ?`,
      )
      .run(
        d.message_id,
        d.sender_user_id,
        d.sender_chat_id,
        d.reply_to_chat_id,
        d.reply_to_message_id,
        d.media_album_id,
        d.forward_json,
        d.extra_json,
        d.raw,
        d.present_at,
        deleted?.how ?? null,
        deleted?.at ?? null,
        keepId,
      )
    this.db.prepare('UPDATE messages SET present_at = NULL WHERE id = ? AND present_at = 0').run(keepId)
    const versions = this.db.prepare('SELECT version_at, text, source_id FROM message_versions WHERE message_rowid = ? ORDER BY version_at').all(dropId) as {
      version_at: number
      text: string | null
      source_id: number
    }[]
    for (const v of versions) if (normalizeText(v.text)) this.merge.addVersion(keepId, v.source_id, v.text, v.version_at, null)
    combineMessageMedia(this.db, keepId, dropId)
    this.db.prepare('INSERT OR IGNORE INTO message_sources (message_rowid, source_id) SELECT ?, source_id FROM message_sources WHERE message_rowid = ?').run(keepId, dropId)
    this.db.prepare('DELETE FROM message_versions WHERE message_rowid = ?').run(dropId)
    this.db.prepare('DELETE FROM message_media WHERE message_rowid = ?').run(dropId)
    this.db.prepare('DELETE FROM message_sources WHERE message_rowid = ?').run(dropId)
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(dropId)
  }

  private chat(accountId: number, chatId: number): ChatRow | undefined {
    return this.db.prepare('SELECT * FROM chats WHERE account_id = ? AND chat_id = ?').get(accountId, chatId) as ChatRow | undefined
  }
}

/**
 * Same message seen in two places? Dates may be off by seconds (rounding) or
 * by a whole time-zone offset (HTML exports have local times), so also accept
 * an offset of whole quarter hours up to 14 h when the text agrees.
 */
function sameMessage(a: MsgRow, b: MsgRow): boolean {
  const diff = Math.abs(a.date - b.date)
  if (diff <= 1) return true
  const sameText = normalizeText(a.text) === normalizeText(b.text) && a.kind === b.kind
  if (!sameText) return false
  return diff <= 14 * 3600 && (diff % 900 <= 1 || diff % 900 >= 899)
}
