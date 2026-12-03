import type { DuplicateCandidateDTO, DuplicateEvidenceDTO, GroupToPrivateDTO, NameRecoveryDTO, PersonSummaryDTO } from '@safetygram/shared'
import { type DB, tx } from '../db/db.ts'
import { identityFromRow } from '../directory.ts'
import { displayName, isPlaceholderName, normalizeName, now, timeShift } from '../util.ts'
import { type Consolidator, isSyntheticChat, isSyntheticUser } from './consolidate.ts'

interface UserRow {
  user_id: number
  first_name: string | null
  last_name: string | null
  username: string | null
  phone: string | null
  photo_media_id: number | null
  is_bot: number
  deleted_at: number | null
  custom_name: string | null
  last_active_at: number | null
  message_count: number
}

interface NameSnap {
  user_id: number
  first_name: string | null
  last_name: string | null
  username: string | null
  phone: string | null
  observed_at: number
}

/** More records than this sharing one name/username/phone: too common to mean anything. */
const MAX_SHARING = 4
/** Messages in common (same id, same moment) needed to suggest two chats are one. */
const MIN_SHARED = 2
const MAX_RESULTS = 500

const fullName = (first: string | null, last: string | null) => [first, last].filter(Boolean).join(' ').trim()

/** Names compared loosely: case, accents, punctuation and emoji don't matter. */
function nameKey(name: string): string | null {
  const k = normalizeName(name)
  if (k.length < 4 || k === 'deleted account') return null
  return k
}

const phoneKey = (p: string | null) => {
  const d = (p ?? '').replace(/\D/g, '')
  return d.length >= 7 ? d : null
}

/**
 * Tools that look across the whole archive for people records to clean up:
 * deleted accounts whose name is only in their history, and one person split
 * across several records (an import placeholder and the real account, or a
 * deleted account and the new one the person made).
 */
export class PeopleTools {
  private readonly db: DB
  private readonly consolidate: Consolidator
  private readonly clock: () => number

  constructor(db: DB, consolidate: Consolidator, clock: () => number = now) {
    this.db = db
    this.consolidate = consolidate
    this.clock = clock
  }

  private summary(r: UserRow): PersonSummaryDTO {
    return { ...identityFromRow(r), messageCount: r.message_count, lastActiveAt: r.last_active_at }
  }

  private person(userId: number): PersonSummaryDTO | null {
    const r = this.db
      .prepare('SELECT u.*, (SELECT count(*) FROM messages m WHERE m.sender_user_id = u.user_id) AS message_count FROM users u WHERE u.user_id = ?')
      .get(userId) as UserRow | undefined
    return r ? this.summary(r) : null
  }

  // ------------------------------------------------------ groups to private

  /** Groups an import made up that look like private chats (see Consolidator.likelyPrivate). */
  groupsToPrivate(): GroupToPrivateDTO[] {
    return this.consolidate.likelyPrivateGroups().flatMap((g) => {
      const peer = this.person(g.peerUserId)
      if (!peer) return []
      return [
        {
          accountId: g.accountId,
          chatId: g.chatId,
          title: g.title,
          messageCount: g.messageCount,
          lastMessageAt: g.lastMessageAt,
          ownMessages: g.ownMessages,
          peer,
          alsoAs: g.alsoAs.map((u) => this.person(u)).filter((p): p is PersonSummaryDTO => p !== null),
          privateChatId: g.privateChatId,
        },
      ]
    })
  }

  // --------------------------------------------------------- deleted names

  /** Deleted accounts that show no name although their name history has one. */
  nameRecoveries(): NameRecoveryDTO[] {
    const rows = this.db
      .prepare(
        `SELECT u.*, (SELECT count(*) FROM messages m WHERE m.sender_user_id = u.user_id) AS message_count FROM users u
         WHERE u.deleted_at IS NOT NULL AND coalesce(u.first_name, '') = '' AND coalesce(u.last_name, '') = '' AND u.custom_name IS NULL
           AND EXISTS (SELECT 1 FROM user_snapshots s WHERE s.user_id = u.user_id AND (coalesce(s.first_name, '') <> '' OR coalesce(s.last_name, '') <> ''))
         ORDER BY u.deleted_at DESC`,
      )
      .all() as UserRow[]
    const snaps = this.db.prepare(
      `SELECT first_name, last_name, max(observed_at) AS observed_at FROM user_snapshots
       WHERE user_id = ? AND (coalesce(first_name, '') <> '' OR coalesce(last_name, '') <> '')
       GROUP BY first_name, last_name ORDER BY observed_at DESC`,
    )
    const out: NameRecoveryDTO[] = []
    for (const r of rows) {
      const names = (snaps.all(r.user_id) as { first_name: string | null; last_name: string | null; observed_at: number }[]).filter(
        (s) => !isPlaceholderName(s.first_name, s.last_name),
      )
      const best = names[0]
      if (!best) continue
      out.push({
        person: this.summary(r),
        firstName: best.first_name || null,
        lastName: best.last_name || null,
        name: displayName(best.first_name, best.last_name, null),
        seenAt: best.observed_at,
        otherNames: [...new Set(names.slice(1).map((n) => fullName(n.first_name, n.last_name)))].filter((n) => n !== fullName(best.first_name, best.last_name)),
      })
    }
    return out
  }

  /** Show the newest name from their history for these deleted accounts. Returns how many changed. */
  restoreNames(userIds: number[]): number {
    const want = new Set(userIds)
    const set = this.db.prepare(
      `UPDATE users SET first_name = ?, last_name = ?
       WHERE user_id = ? AND deleted_at IS NOT NULL AND coalesce(first_name, '') = '' AND coalesce(last_name, '') = '' AND custom_name IS NULL`,
    )
    return tx(this.db, () => {
      let n = 0
      for (const r of this.nameRecoveries()) {
        if (want.has(r.person.userId)) n += set.run(r.firstName, r.lastName, r.person.userId).changes
      }
      return n
    })
  }

  // ------------------------------------------------------------ duplicates

  /** Never suggest this pair again. */
  dismiss(a: number, b: number): void {
    const [x, y] = a < b ? [a, b] : [b, a]
    this.db.prepare('INSERT OR REPLACE INTO merge_dismissals (user_a, user_b, dismissed_at) VALUES (?, ?, ?)').run(x, y, this.clock())
  }

  /**
   * Pairs of people records that may be one person, where at least one record
   * is one Telegram no longer updates (deleted, nameless, or made up by an
   * import) and so can be merged into the other.
   */
  duplicates(): DuplicateCandidateDTO[] {
    // Only people the archive has something for.
    const users = this.db
      .prepare(
        `SELECT u.*, (SELECT count(*) FROM messages m WHERE m.sender_user_id = u.user_id) AS message_count FROM users u
         WHERE u.is_contact = 1 OR EXISTS (SELECT 1 FROM chats c WHERE c.peer_user_id = u.user_id)
           OR EXISTS (SELECT 1 FROM messages m WHERE m.sender_user_id = u.user_id)`,
      )
      .all() as UserRow[]
    const byId = new Map(users.map((u) => [u.user_id, u]))
    const mergeable = (u: UserRow) => this.consolidate.canMergeAway(u)

    // ---- identity keys: current, custom and historical names, usernames, phones
    const keys = new Map<string, { kind: DuplicateEvidenceDTO['kind']; detail: string; ids: Set<number> }>()
    const add = (kind: DuplicateEvidenceDTO['kind'], key: string | null, detail: string, userId: number) => {
      if (!key) return
      const k = `${kind}:${key}`
      let e = keys.get(k)
      if (!e) keys.set(k, (e = { kind, detail, ids: new Set() }))
      e.ids.add(userId)
    }
    const addIdentity = (userId: number, first: string | null, last: string | null, username: string | null, phone: string | null) => {
      if (!isPlaceholderName(first, last)) {
        const n = fullName(first, last)
        add('name', nameKey(n), n, userId)
      }
      if (username) add('username', username.toLowerCase(), `@${username}`, userId)
      const p = phoneKey(phone)
      if (p) add('phone', p, `+${p}`, userId)
    }
    for (const u of users) {
      if (u.is_bot) continue
      addIdentity(u.user_id, u.first_name, u.last_name, u.username, u.phone)
      if (u.custom_name) add('name', nameKey(u.custom_name), u.custom_name, u.user_id)
    }
    for (const s of this.db
      .prepare("SELECT DISTINCT user_id, first_name, last_name, username, phone, 0 AS observed_at FROM user_snapshots WHERE user_type <> 'deleted'")
      .iterate() as IterableIterator<NameSnap>) {
      const u = byId.get(s.user_id)
      if (u && !u.is_bot) addIdentity(s.user_id, s.first_name, s.last_name, s.username, s.phone)
    }

    const pairs = new Map<string, { a: number; b: number; evidence: Map<string, DuplicateEvidenceDTO> }>()
    const note = (a: number, b: number, ev: DuplicateEvidenceDTO) => {
      const [x, y] = a < b ? [a, b] : [b, a]
      const k = `${x}:${y}`
      let p = pairs.get(k)
      if (!p) pairs.set(k, (p = { a: x, b: y, evidence: new Map() }))
      p.evidence.set(`${ev.kind}:${ev.detail.toLowerCase()}`, ev)
    }
    for (const e of keys.values()) {
      if (e.ids.size < 2 || e.ids.size > MAX_SHARING) continue
      const ids = [...e.ids]
      for (let i = 0; i < ids.length; i++)
        for (let j = i + 1; j < ids.length; j++) {
          const a = byId.get(ids[i]!)!
          const b = byId.get(ids[j]!)!
          if (mergeable(a) || mergeable(b)) note(a.user_id, b.user_id, { kind: e.kind, detail: e.detail })
        }
    }

    // ---- chat names: an HTML export doesn't say whether a chat is personal, so
    // an import makes a group of one it can't place. With only two people in
    // it, the chat is likely named after the one who isn't the account.
    for (const { u, title } of this.twoPersonGroups()) {
      const k = nameKey(title)
      const same = k ? keys.get(`name:${k}`)?.ids : undefined
      const who = byId.get(u)
      if (!same || same.has(u) || same.size > MAX_SHARING || !who || who.is_bot) continue
      for (const v of same) {
        const other = byId.get(v)!
        if (mergeable(who) || mergeable(other)) note(u, v, { kind: 'chat', detail: title })
      }
    }

    // ---- messages in common between a mergeable person's personal chat and another personal chat
    for (const [a, b, n] of this.sharedChats(byId, mergeable)) if (byId.has(a) && byId.has(b)) note(a, b, { kind: 'messages', detail: `${n} message${n === 1 ? '' : 's'} in common` })

    const dismissed = new Set(
      (this.db.prepare('SELECT user_a, user_b FROM merge_dismissals').all() as { user_a: number; user_b: number }[]).map((d) => `${d.user_a}:${d.user_b}`),
    )
    const out: DuplicateCandidateDTO[] = []
    for (const [k, p] of pairs) {
      if (dismissed.has(k)) continue
      const a = byId.get(p.a)!
      const b = byId.get(p.b)!
      const ma = mergeable(a)
      const mb = mergeable(b)
      let from: UserRow
      let into: UserRow
      if (ma !== mb) [from, into] = ma ? [a, b] : [b, a]
      else [from, into] = preferInto(a, b) === a ? [b, a] : [a, b]
      const evidence = [...p.evidence.values()].sort((x, y) => ORDER[x.kind] - ORDER[y.kind])
      out.push({
        from: this.summary(from),
        into: this.summary(into),
        strong: evidence.some((e) => e.kind !== 'name' && e.kind !== 'chat'),
        evidence,
        swappable: ma && mb,
      })
    }
    out.sort(
      (x, y) =>
        Number(y.strong) - Number(x.strong) ||
        y.evidence.length - x.evidence.length ||
        y.from.messageCount + y.into.messageCount - (x.from.messageCount + x.into.messageCount),
    )
    return out.slice(0, MAX_RESULTS)
  }

  /**
   * People in groups an import made up (it couldn't tell a personal chat from
   * a group) that have exactly two senders, none of them named like the chat:
   * each sender who isn't the account, with the chat's name.
   */
  private twoPersonGroups(): { u: number; title: string }[] {
    const chats = this.db
      .prepare(
        `SELECT c.account_id, c.chat_id, c.title, a.tg_user_id AS owner FROM chats c JOIN accounts a ON a.account_id = c.account_id
         WHERE c.kind = 'basic_group' AND c.title IS NOT NULL`,
      )
      .all() as { account_id: number; chat_id: number; title: string; owner: number | null }[]
    const senders = this.db.prepare(
      `SELECT sender_user_id AS id, max(is_outgoing) AS out FROM messages
       WHERE account_id = ? AND chat_id = ? AND sender_user_id IS NOT NULL GROUP BY sender_user_id LIMIT 3`,
    )
    const names = this.db.prepare(
      `SELECT first_name, last_name, custom_name FROM users WHERE user_id = ?
       UNION SELECT first_name, last_name, NULL FROM user_snapshots WHERE user_id = ? AND user_type <> 'deleted'`,
    )
    const out: { u: number; title: string }[] = []
    for (const c of chats) {
      if (!isSyntheticChat(c.chat_id)) continue
      const k = nameKey(c.title)
      if (!k) continue
      const s = senders.all(c.account_id, c.chat_id) as { id: number; out: number }[]
      if (s.length !== 2) continue
      const called = (id: number) =>
        (names.all(id, id) as { first_name: string | null; last_name: string | null; custom_name: string | null }[]).some(
          (n) => nameKey(fullName(n.first_name, n.last_name)) === k || (n.custom_name !== null && nameKey(n.custom_name) === k),
        )
      if (s.some((x) => called(x.id))) continue
      for (const x of s) if (!x.out && x.id !== c.owner) out.push({ u: x.id, title: c.title })
    }
    return out
  }

  /**
   * [personA, personB, n] for private chats of one account that hold n of the
   * same messages. Private-chat message ids are numbered per account, not per
   * chat, so one id in two private chats is one message recorded twice (e.g.
   * by an import that couldn't tell who the chat was with). The dates must
   * agree too, allowing one consistent time-zone shift (old HTML exports have
   * local times). Secret chats number their own messages and are left out.
   */
  private sharedChats(byId: Map<number, UserRow>, mergeable: (u: UserRow) => boolean): [number, number, number][] {
    const chats = this.db
      .prepare(`SELECT account_id, chat_id, peer_user_id FROM chats WHERE kind = 'private' AND peer_user_id IS NOT NULL`)
      .all() as { account_id: number; chat_id: number; peer_user_id: number }[]
    const loose = chats.filter((c) => {
      const u = byId.get(c.peer_user_id)
      return u && mergeable(u)
    })
    if (!loose.length) return []
    const looseIds = this.db.prepare('SELECT message_id, date FROM messages WHERE account_id = ? AND chat_id = ? AND message_id IS NOT NULL')
    const wanted = new Map<string, { chat: string; date: number }[]>() // account:message id -> where loose chats have it
    for (const c of loose) {
      for (const r of looseIds.iterate(c.account_id, c.chat_id) as IterableIterator<{ message_id: number; date: number }>) {
        const k = `${c.account_id}:${r.message_id}`
        let l = wanted.get(k)
        if (!l) wanted.set(k, (l = []))
        l.push({ chat: `${c.account_id}:${c.chat_id}`, date: r.date })
      }
    }
    const peer = new Map(chats.map((c) => [`${c.account_id}:${c.chat_id}`, c.peer_user_id]))
    // Distinct messages per (chat pair, time shift); a pair's score is its best shift.
    const buckets = new Map<string, Set<string>>()
    const iter = this.db
      .prepare(
        `SELECT m.account_id, m.chat_id, m.message_id, m.date FROM messages m JOIN chats c ON c.account_id = m.account_id AND c.chat_id = m.chat_id
         WHERE c.kind = 'private' AND c.peer_user_id IS NOT NULL AND m.message_id IS NOT NULL`,
      )
      .iterate() as IterableIterator<{ account_id: number; chat_id: number; message_id: number; date: number }>
    for (const m of iter) {
      const k = `${m.account_id}:${m.message_id}`
      const there = wanted.get(k)
      if (!there) continue
      const chat = `${m.account_id}:${m.chat_id}`
      for (const w of there) {
        if (w.chat === chat) continue
        const shift = timeShift(m.date - w.date)
        if (shift === null) continue
        // Orient the pair so two loose chats give the same key from either side.
        const bk = w.chat < chat ? `${w.chat}|${chat}|${shift}` : `${chat}|${w.chat}|${-shift}`
        let s = buckets.get(bk)
        if (!s) buckets.set(bk, (s = new Set()))
        s.add(k)
      }
    }
    const best = new Map<string, number>() // "personA:personB" -> messages in common
    for (const [bk, ids] of buckets) {
      const [ca, cb] = bk.split('|') as [string, string]
      const a = peer.get(ca)!
      const b = peer.get(cb)!
      if (a === b) continue
      const pk = a < b ? `${a}:${b}` : `${b}:${a}`
      best.set(pk, Math.max(best.get(pk) ?? 0, ids.size))
    }
    const out: [number, number, number][] = []
    for (const [pk, n] of best) {
      const [a, b] = pk.split(':').map(Number) as [number, number]
      if (n >= MIN_SHARED) out.push([a, b, n])
    }
    return out
  }
}

const ORDER: Record<DuplicateEvidenceDTO['kind'], number> = { username: 0, phone: 1, messages: 2, name: 3, chat: 4 }

/** When both records could be merged away, keep the one most like a real, current account. */
function preferInto(a: UserRow, b: UserRow): UserRow {
  const score = (u: UserRow) => [isSyntheticUser(u.user_id) ? 0 : 1, u.deleted_at === null ? 1 : 0, u.first_name || u.last_name ? 1 : 0, u.message_count]
  const sa = score(a)
  const sb = score(b)
  for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return sa[i]! > sb[i]! ? a : b
  return a.user_id < b.user_id ? a : b
}
