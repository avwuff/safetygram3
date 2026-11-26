import type { ChatKind } from '@safetygram/shared'
import type { DB } from '../db/db.ts'
import { isSyntheticChat } from '../ingest/consolidate.ts'
import { normalizeName, timeShift } from '../util.ts'

/** One message of a backup's chat: tdlib message id and date (unix seconds). */
export interface MessageSample {
  messageId: number
  date: number
}

export interface ChatMatch {
  chatId: number
  kind: ChatKind
  peerUserId: number | null
  /** How many of the samples it has (under one time shift). */
  matched: number
  /** The name it was matched under isn't its current one (only an earlier one). */
  byOldName: boolean
  /** Matched on shared messages alone: the name was never this person's (or there was none). */
  messagesOnly: boolean
}

/** Messages looked up per chat; spread evenly over the chat. */
const MAX_SAMPLES = 400
/** At least this many shared messages (or every sample, when the chat has fewer). */
const MIN_MATCHED = 3
/** The winner needs this many times the matches of any rival. */
const DOMINANCE = 3
/** A personal chat that has more than this share of the messages is the same chat, whatever it is called. */
const SAME_PERSON_SHARE = 0.75

/** Up to MAX_SAMPLES of `all`, spread evenly. */
export function spreadSamples(all: MessageSample[]): MessageSample[] {
  if (all.length <= MAX_SAMPLES) return all
  const out: MessageSample[] = []
  for (let i = 0; i < MAX_SAMPLES; i++) out.push(all[Math.floor((i * all.length) / MAX_SAMPLES)]!)
  return out
}

/**
 * The known chat a backup's chat is a copy of, judged by the messages they
 * share: same Telegram message id and the same moment (allowing one
 * consistent time-zone shift, for exports that store local time). Private and
 * basic-group message ids are numbered per account, so a run of shared ids is
 * conclusive; in supergroups ids repeat across chats, but not at the same
 * moments. Messages only `sourceId` itself has (an earlier run of this
 * import) don't count. Null unless one chat clearly wins.
 *
 * The winner must also have been called `name` at some point (the person's
 * name or the group's title, current or in its history). The one exception is
 * a personal chat that has more than three quarters of the messages: that is
 * the same person whatever the backup calls them (e.g. "Deleted Account").
 */
export function matchChatByMessages(db: DB, accountId: number, sourceId: number, name: string, samples: MessageSample[]): ChatMatch | null {
  const n = normalizeName(name)
  const wanted = n && n !== 'deleted account' ? n : null
  const picked = spreadSamples(samples)
  if (!picked.length) return null
  const find = db.prepare(
    `SELECT m.chat_id, m.date FROM messages m JOIN chats c ON c.account_id = m.account_id AND c.chat_id = m.chat_id
     WHERE m.account_id = ? AND m.message_id = ? AND c.kind <> 'secret'
       AND EXISTS (SELECT 1 FROM message_sources s WHERE s.message_rowid = m.id AND s.source_id <> ?)`,
  )
  // chat -> shift -> count
  const tally = new Map<number, Map<number, number>>()
  for (const s of picked) {
    for (const r of find.iterate(accountId, s.messageId, sourceId) as IterableIterator<{ chat_id: number; date: number }>) {
      const shift = timeShift(r.date - s.date)
      if (shift === null) continue
      let byShift = tally.get(r.chat_id)
      if (!byShift) tally.set(r.chat_id, (byShift = new Map()))
      byShift.set(shift, (byShift.get(shift) ?? 0) + 1)
    }
  }
  const scored = [...tally].map(([chatId, byShift]) => {
    let best = 0
    let shift = 0
    for (const [k, n] of byShift) if (n > best || (n === best && k === 0)) [best, shift] = [n, k]
    return { chatId, matched: best, shift }
  })
  // Copies left by earlier imports (placeholder chats) only compete with each
  // other: a real chat that clearly matches wins over them.
  for (const placeholders of [false, true]) {
    const group = scored.filter((c) => isSyntheticChat(c.chatId) === placeholders).sort((a, b) => b.matched - a.matched)
    const top = group[0]
    if (!top) continue
    const enough = top.matched >= Math.min(MIN_MATCHED, picked.length) && (top.matched >= MIN_MATCHED || top.shift === 0)
    if (!enough) continue
    const rival = group[1]?.matched ?? 0
    if (top.matched < rival * DOMINANCE) return null // two chats both look like it
    const chat = db.prepare('SELECT kind, peer_user_id FROM chats WHERE account_id = ? AND chat_id = ?').get(accountId, top.chatId) as
      | { kind: ChatKind; peer_user_id: number | null }
      | undefined
    if (!chat) return null
    const names = chatNames(db, accountId, top.chatId, chat.peer_user_id)
    const found = { chatId: top.chatId, kind: chat.kind, peerUserId: chat.peer_user_id, matched: top.matched }
    if (wanted && names.all.has(wanted)) return { ...found, byOldName: !names.current.has(wanted), messagesOnly: false }
    const personal = (chat.kind === 'private' || chat.kind === 'bot') && chat.peer_user_id !== null
    if (personal && top.matched > picked.length * SAME_PERSON_SHARE) return { ...found, byOldName: false, messagesOnly: true }
    return null
  }
  return null
}

/** Every name a chat has gone by (normalized): its person's names for a personal chat, else its titles. */
function chatNames(db: DB, accountId: number, chatId: number, peerUserId: number | null): { current: Set<string>; all: Set<string> } {
  const current = new Set<string>()
  const all = new Set<string>()
  const add = (set: Set<string>, ...parts: (string | null)[]) => {
    const n = normalizeName(parts.filter(Boolean).join(' '))
    if (n) set.add(n)
  }
  if (peerUserId !== null) {
    const u = db.prepare('SELECT first_name, last_name, custom_name FROM users WHERE user_id = ?').get(peerUserId) as
      | { first_name: string | null; last_name: string | null; custom_name: string | null }
      | undefined
    if (u) {
      add(current, u.first_name, u.last_name)
      add(current, u.custom_name)
    }
    for (const s of db.prepare('SELECT DISTINCT first_name, last_name FROM user_snapshots WHERE user_id = ?').iterate(peerUserId) as IterableIterator<{
      first_name: string | null
      last_name: string | null
    }>)
      add(all, s.first_name, s.last_name)
  } else {
    const c = db.prepare('SELECT title, custom_title FROM chats WHERE account_id = ? AND chat_id = ?').get(accountId, chatId) as
      | { title: string | null; custom_title: string | null }
      | undefined
    add(current, c?.title ?? null)
    add(current, c?.custom_title ?? null)
    for (const s of db.prepare('SELECT DISTINCT title FROM chat_snapshots WHERE account_id = ? AND chat_id = ?').iterate(accountId, chatId) as IterableIterator<{
      title: string | null
    }>)
      add(all, s.title)
  }
  for (const n of current) all.add(n)
  return { current, all }
}
