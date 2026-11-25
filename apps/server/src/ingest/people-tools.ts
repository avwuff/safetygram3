import type { DuplicateCandidateDTO, DuplicateEvidenceDTO, NameRecoveryDTO, PersonSummaryDTO } from '@safetygram/shared'
import { type DB, tx } from '../db/db.ts'
import { identityFromRow } from '../directory.ts'
import { displayName, isPlaceholderName, normalizeText, now } from '../util.ts'
import { type Consolidator, isSyntheticUser } from './consolidate.ts'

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
/** Message texts shorter than this are too generic ("ok", "thanks") to tie two chats together. */
const MIN_TEXT = 12
/** Texts compared per placeholder chat. */
const TEXT_SAMPLE = 400
/** A text found in more chats than this is boilerplate (a forwarded notice, a greeting). */
const MAX_TEXT_CHATS = 3
const MAX_RESULTS = 500

const fullName = (first: string | null, last: string | null) => [first, last].filter(Boolean).join(' ').trim()

/** Names compared loosely: case, accents, punctuation and emoji don't matter. */
function nameKey(name: string): string | null {
  const k = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
  if (k.length < 4 || k === 'deleted account') return null
  return k
}

const phoneKey = (p: string | null) => {
  const d = (p ?? '').replace(/\D/g, '')
  return d.length >= 7 ? d : null
}

const textKey = (t: string | null) => {
  const k = normalizeText(t).toLowerCase()
  return k.length >= MIN_TEXT ? k : null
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

    // ---- messages in common between a mergeable person's personal chat and another personal chat
    for (const [a, b, n] of this.sharedChats(byId, mergeable)) note(a, b, { kind: 'messages', detail: `${n} message${n === 1 ? '' : 's'} in common` })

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
        strong: evidence.some((e) => e.kind !== 'name'),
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

  /** [personA, personB, distinct texts in common] for personal chats of the same account that share messages. */
  private sharedChats(byId: Map<number, UserRow>, mergeable: (u: UserRow) => boolean): [number, number, number][] {
    const chats = this.db
      .prepare(`SELECT account_id, chat_id, peer_user_id FROM chats WHERE kind IN ('private', 'secret') AND peer_user_id IS NOT NULL`)
      .all() as { account_id: number; chat_id: number; peer_user_id: number }[]
    const loose = chats.filter((c) => {
      const u = byId.get(c.peer_user_id)
      return u && mergeable(u)
    })
    if (!loose.length) return []
    // Texts of the loose chats, then one pass over every personal chat's messages.
    const sample = this.db.prepare(
      `SELECT DISTINCT text FROM messages WHERE account_id = ? AND chat_id = ? AND text IS NOT NULL AND length(text) >= ${MIN_TEXT} LIMIT ${TEXT_SAMPLE}`,
    )
    const wanted = new Map<string, Set<string>>() // account:text -> loose chat keys
    for (const c of loose) {
      for (const { text } of sample.all(c.account_id, c.chat_id) as { text: string }[]) {
        const t = textKey(text)
        if (!t) continue
        const k = `${c.account_id}:${t}`
        let s = wanted.get(k)
        if (!s) wanted.set(k, (s = new Set()))
        s.add(`${c.account_id}:${c.chat_id}`)
      }
    }
    const peer = new Map(chats.map((c) => [`${c.account_id}:${c.chat_id}`, c.peer_user_id]))
    const seenIn = new Map<string, Set<string>>() // account:text -> every personal chat having it
    const iter = this.db
      .prepare(
        `SELECT m.account_id, m.chat_id, m.text FROM messages m JOIN chats c ON c.account_id = m.account_id AND c.chat_id = m.chat_id
         WHERE c.kind IN ('private', 'secret') AND c.peer_user_id IS NOT NULL AND m.text IS NOT NULL AND length(m.text) >= ${MIN_TEXT}`,
      )
      .iterate() as IterableIterator<{ account_id: number; chat_id: number; text: string }>
    for (const m of iter) {
      const t = textKey(m.text)
      if (!t) continue
      const k = `${m.account_id}:${t}`
      if (!wanted.has(k)) continue
      let s = seenIn.get(k)
      if (!s) seenIn.set(k, (s = new Set()))
      s.add(`${m.account_id}:${m.chat_id}`)
    }
    const counts = new Map<string, number>() // "personA:personB" -> distinct texts in common
    for (const [k, chatsWith] of seenIn) {
      if (chatsWith.size < 2 || chatsWith.size > MAX_TEXT_CHATS) continue
      for (const looseChat of wanted.get(k)!) {
        for (const other of chatsWith) {
          if (other === looseChat) continue
          const a = peer.get(looseChat)!
          const b = peer.get(other)!
          if (a === b) continue
          const pk = a < b ? `${a}:${b}` : `${b}:${a}`
          counts.set(pk, (counts.get(pk) ?? 0) + 1)
        }
      }
    }
    // A loose chat and another person's chat counted from both sides when both are loose; halve that.
    const out: [number, number, number][] = []
    for (const [pk, n0] of counts) {
      const [a, b] = pk.split(':').map(Number) as [number, number]
      const both = mergeable(byId.get(a)!) && mergeable(byId.get(b)!)
      const n = both ? Math.ceil(n0 / 2) : n0
      if (n >= 3) out.push([a, b, n])
    }
    return out
  }
}

const ORDER: Record<DuplicateEvidenceDTO['kind'], number> = { username: 0, phone: 1, messages: 2, name: 3 }

/** When both records could be merged away, keep the one most like a real, current account. */
function preferInto(a: UserRow, b: UserRow): UserRow {
  const score = (u: UserRow) => [isSyntheticUser(u.user_id) ? 0 : 1, u.deleted_at === null ? 1 : 0, u.first_name || u.last_name ? 1 : 0, u.message_count]
  const sa = score(a)
  const sb = score(b)
  for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return sa[i]! > sb[i]! ? a : b
  return a.user_id < b.user_id ? a : b
}
