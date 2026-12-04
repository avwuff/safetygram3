import type { CallTotals, ChatKind, PrivateChatStatsDTO, SplitCount, StatsOverviewDTO } from '@safetygram/shared'
import type { DB } from '../db/db.ts'
import type { Directory } from '../directory.ts'

/** One-to-one chats: what a person's page counts as a private chat with them. */
const ONE_TO_ONE = "('private', 'secret', 'bot')"
/** Private chats with people, for the Stats page. */
const WITH_PEOPLE = new Set<ChatKind>(['private', 'secret'])
/** A gap this long (seconds) between messages starts a new conversation. */
const CONVERSATION_GAP = 6 * 3600
/** Answers slower than this (seconds) are not counted as replies. */
const REPLY_WINDOW = 12 * 3600
/** How long a Stats page result is kept (ms). */
const OVERVIEW_TTL = 5 * 60_000
/**
 * Telegram started in August 2013. An earlier date (often 0, from an import that
 * had none) is wrong: such messages are counted, but left out of the charts by time.
 */
export const EARLIEST_DATE = Date.UTC(2013, 7, 1) / 1000

const split = (): SplitCount => ({ you: 0, them: 0 })
const side = (outgoing: unknown): keyof SplitCount => (outgoing ? 'you' : 'them')
const pad = (n: number) => String(n).padStart(2, '0')
/** "2024-03" of a time already shifted to the viewer's zone. */
const monthOf = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`
const dayOf = (dayNumber: number) => new Date(dayNumber * 86_400_000).toISOString().slice(0, 10)

/** Every month from the first key to the last, so charts show the quiet months too; `fromJanuary` starts at the first year's January. */
function monthRange(keys: Iterable<string>, fromJanuary = false): string[] {
  const sorted = [...keys].sort()
  if (!sorted.length) return []
  const out: string[] = []
  let [y, m] = sorted[0]!.split('-').map(Number) as [number, number]
  if (fromJanuary) m = 1
  const last = sorted[sorted.length - 1]!
  for (;;) {
    const k = `${y}-${pad(m)}`
    out.push(k)
    if (k >= last) return out
    if (++m > 12) (m = 1), y++
  }
}

function median(xs: number[]): number | null {
  if (!xs.length) return null
  xs.sort((a, b) => a - b)
  const mid = xs.length >> 1
  return xs.length % 2 ? xs[mid]! : Math.round((xs[mid - 1]! + xs[mid]!) / 2)
}

const grid = () => Array.from({ length: 7 }, () => Array<number>(24).fill(0))
const noCalls = (): CallTotals => ({ total: 0, answered: 0, missed: 0, video: 0, seconds: 0 })

/** Charts and counts for the Stats page and for private chats on a person's page. */
export class StatsQueries {
  private readonly cache = new Map<string, { at: number; value: Promise<StatsOverviewDTO> }>()

  private readonly db: DB
  private readonly dir: Directory

  constructor(db: DB, dir: Directory) {
    this.db = db
    this.dir = dir
  }

  /** Private chats with a person (following merges), most messages first. `tz`: the viewer's offset from UTC in minutes. */
  privateChats(userId: number, tz: number): PrivateChatStatsDTO[] {
    const alias = this.db.prepare('SELECT to_user_id FROM user_aliases WHERE from_user_id = ?').get(userId) as { to_user_id: number } | undefined
    if (alias) userId = alias.to_user_id
    const chats = this.db
      .prepare(`SELECT account_id, chat_id FROM chats WHERE peer_user_id = ? AND kind IN ${ONE_TO_ONE} ORDER BY message_count DESC, account_id`)
      .all(userId) as { account_id: number; chat_id: number }[]
    return chats.map((c) => this.privateChat(c.account_id, c.chat_id, tz)).filter((s) => s.messages.you + s.messages.them > 0)
  }

  privateChat(accountId: number, chatId: number, tz: number): PrivateChatStatsDTO {
    const off = tz * 60
    const rows = this.db
      .prepare(
        `SELECT date, is_outgoing, kind, deleted_at IS NOT NULL, edit_count > 0, coalesce(length(text), 0)
         FROM messages WHERE account_id = ? AND chat_id = ? ORDER BY date, id`,
      )
      .raw()
      .all(accountId, chatId) as [number, number, string, number, number, number][]
    const messages = split()
    const deleted = split()
    const edited = split()
    const characters = split()
    const starts = split()
    const replies: Record<keyof SplitCount, number[]> = { you: [], them: [] }
    const kinds = new Map<string, SplitCount>()
    const months = new Map<string, SplitCount & { deleted: number }>()
    const hours = Array.from({ length: 24 }, split)
    const weekdays = Array.from({ length: 7 }, split)
    const days = new Map<number, number>()
    let prev: { date: number; side: keyof SplitCount } | null = null
    for (const [date, out, kind, del, ed, len] of rows) {
      const s = side(out)
      messages[s]++
      if (del) deleted[s]++
      if (ed) edited[s]++
      characters[s] += len
      const k = kinds.get(kind) ?? kinds.set(kind, split()).get(kind)!
      k[s]++
      if (date < EARLIEST_DATE) continue
      const local = date + off
      const d = new Date(local * 1000)
      const mk = monthOf(d)
      const m = months.get(mk) ?? months.set(mk, { ...split(), deleted: 0 }).get(mk)!
      m[s]++
      if (del) m.deleted++
      hours[d.getUTCHours()]![s]++
      weekdays[d.getUTCDay()]![s]++
      const dn = Math.floor(local / 86400)
      days.set(dn, (days.get(dn) ?? 0) + 1)
      // Conversations and replies: written messages only.
      if (kind === 'service' || kind === 'call') continue
      if (!prev || date - prev.date >= CONVERSATION_GAP) starts[s]++
      else if (prev.side !== s && date - prev.date <= REPLY_WINDOW) replies[s].push(date - prev.date)
      prev = { date, side: s }
    }

    let busiestDay: PrivateChatStatsDTO['busiestDay'] = null
    for (const [dn, count] of days) if (!busiestDay || count > busiestDay.count) busiestDay = { day: dayOf(dn), count }
    let longestStreak: PrivateChatStatsDTO['longestStreak'] = null
    const sortedDays = [...days.keys()].sort((a, b) => a - b)
    for (let i = 0; i < sortedDays.length; ) {
      let j = i
      while (j + 1 < sortedDays.length && sortedDays[j + 1] === sortedDays[j]! + 1) j++
      const len = j - i + 1
      if (!longestStreak || len > longestStreak.days) longestStreak = { days: len, from: dayOf(sortedDays[i]!), to: dayOf(sortedDays[j]!) }
      i = j + 1
    }

    const withMedia = split()
    for (const r of this.db
      .prepare(
        `SELECT m.is_outgoing AS o, count(DISTINCT m.id) AS n FROM messages m JOIN message_media mm ON mm.message_rowid = m.id AND mm.role = 'main'
         WHERE m.account_id = ? AND m.chat_id = ? AND m.kind <> 'service' GROUP BY m.is_outgoing`,
      )
      .all(accountId, chatId) as { o: number; n: number }[])
      withMedia[side(r.o)] += r.n

    return {
      accountId,
      chatId,
      title: this.dir.chatTitle(accountId, chatId),
      firstMessageAt: rows.find((r) => r[0] >= EARLIEST_DATE)?.[0] ?? null,
      lastMessageAt: rows[rows.length - 1]?.[0] ?? null,
      activeDays: days.size,
      messages,
      deleted,
      edited,
      withMedia,
      characters,
      kinds: [...kinds].map(([kind, c]) => ({ kind, ...c })).sort((a, b) => b.you + b.them - (a.you + a.them)),
      months: monthRange(months.keys()).map((month) => ({ month, ...(months.get(month) ?? { ...split(), deleted: 0 }) })),
      hours,
      weekdays,
      busiestDay,
      longestStreak,
      conversationStarts: starts,
      medianReply: { you: median(replies.you), them: median(replies.them) },
      calls: this.calls(accountId, chatId),
    }
  }

  private calls(accountId: number, chatId: number, into = noCalls()): CallTotals {
    const rows = this.db
      .prepare(
        `SELECT json_extract(extra_json, '$.outcome') AS outcome, json_extract(extra_json, '$.video') AS video, json_extract(extra_json, '$.duration') AS duration
         FROM messages WHERE account_id = ? AND chat_id = ? AND kind = 'call'`,
      )
      .all(accountId, chatId) as { outcome: string | null; video: number | null; duration: number | null }[]
    for (const r of rows) {
      into.total++
      if (r.outcome === 'answered') into.answered++
      if (r.outcome === 'missed') into.missed++
      if (r.video) into.video++
      into.seconds += r.duration ?? 0
    }
    return into
  }

  /**
   * The Stats page. Worked out chat by chat, giving way to other work between
   * chats, and kept for a few minutes: on a big archive it reads every message.
   */
  overview(accountId: number | null, tz: number): Promise<StatsOverviewDTO> {
    const key = `${accountId ?? 'all'}:${tz}`
    const hit = this.cache.get(key)
    if (hit && Date.now() - hit.at < OVERVIEW_TTL) return hit.value
    const value = this.buildOverview(accountId, tz)
    this.cache.set(key, { at: Date.now(), value })
    value.catch(() => this.cache.delete(key))
    return value
  }

  private async buildOverview(accountId: number | null, tz: number): Promise<StatsOverviewDTO> {
    const off = tz * 60
    const acct = accountId ? ' AND account_id = ?' : ''
    const acctArgs = accountId ? [accountId] : []
    const chats = this.db
      .prepare(`SELECT account_id, chat_id, kind, peer_user_id, photo_media_id FROM chats WHERE message_count > 0${acct}`)
      .all(...acctArgs) as { account_id: number; chat_id: number; kind: ChatKind; peer_user_id: number | null; photo_media_id: number | null }[]

    const byHour = this.db.prepare(
      `SELECT (date + ?) / 3600 AS h, count(*) AS n, sum(is_outgoing) AS o, sum(deleted_at IS NOT NULL) AS del,
              sum(deleted_at IS NOT NULL AND is_outgoing) AS odel, sum(edit_count > 0) AS ed, sum(edit_count > 0 AND is_outgoing) AS oed
       FROM messages WHERE account_id = ? AND chat_id = ? GROUP BY h`,
    )
    const firstHour = Math.floor((EARLIEST_DATE + off) / 3600)
    const byKind = this.db.prepare('SELECT kind, count(*) AS n FROM messages WHERE account_id = ? AND chat_id = ? GROUP BY kind')
    const span = this.db.prepare('SELECT min(date) AS first, max(date) AS last FROM messages WHERE account_id = ? AND chat_id = ? AND date >= ?')

    const totals = { messages: 0, deleted: 0, edited: 0 }
    const months = new Map<string, { messages: number; deleted: number }>()
    const heat = grid()
    const chatKinds = new Map<StatsOverviewDTO['chatKinds'][number]['kind'], { chats: number; messages: number; deleted: number }>()
    const messageKinds = new Map<string, number>()
    const groups: { c: (typeof chats)[number]; messages: number; deleted: number }[] = []
    const priv = {
      chats: 0,
      messages: split(),
      deleted: split(),
      edited: split(),
      months: new Map<string, SplitCount>(),
      heat: grid(),
      newPerYear: new Map<number, number>(),
      top: [] as StatsOverviewDTO['private']['top'],
      calls: noCalls(),
    }

    let slice = Date.now()
    for (const c of chats) {
      // Let requests and live messages through now and then.
      if (Date.now() - slice > 30) {
        await new Promise((r) => setImmediate(r))
        slice = Date.now()
      }
      const isPrivate = WITH_PEOPLE.has(c.kind)
      const group = c.kind === 'private' || c.kind === 'secret' ? 'private' : c.kind === 'bot' ? 'bot' : c.kind === 'channel' ? 'channel' : 'group'
      const ck = chatKinds.get(group) ?? chatKinds.set(group, { chats: 0, messages: 0, deleted: 0 }).get(group)!
      const chat = { messages: 0, deleted: 0, you: 0, odel: 0 }
      for (const r of byHour.all(off, c.account_id, c.chat_id) as { h: number; n: number; o: number; del: number; odel: number; ed: number; oed: number }[]) {
        chat.messages += r.n
        chat.deleted += r.del
        chat.you += r.o
        chat.odel += r.odel
        totals.edited += r.ed
        if (isPrivate) {
          priv.edited.you += r.oed
          priv.edited.them += r.ed - r.oed
        }
        if (r.h < firstHour) continue
        const d = new Date(r.h * 3_600_000)
        const mk = monthOf(d)
        const m = months.get(mk) ?? months.set(mk, { messages: 0, deleted: 0 }).get(mk)!
        m.messages += r.n
        m.deleted += r.del
        heat[d.getUTCDay()]![d.getUTCHours()]! += r.n
        if (isPrivate) {
          const pm = priv.months.get(mk) ?? priv.months.set(mk, split()).get(mk)!
          pm.you += r.o
          pm.them += r.n - r.o
          priv.heat[d.getUTCDay()]![d.getUTCHours()]! += r.n
        }
      }
      if (!chat.messages) continue
      for (const r of byKind.all(c.account_id, c.chat_id) as { kind: string; n: number }[]) messageKinds.set(r.kind, (messageKinds.get(r.kind) ?? 0) + r.n)
      totals.messages += chat.messages
      totals.deleted += chat.deleted
      ck.chats++
      ck.messages += chat.messages
      ck.deleted += chat.deleted
      if (group === 'group' || group === 'channel') groups.push({ c, messages: chat.messages, deleted: chat.deleted })
      if (isPrivate) {
        const { first, last } = span.get(c.account_id, c.chat_id, EARLIEST_DATE) as { first: number | null; last: number | null }
        const messages = { you: chat.you, them: chat.messages - chat.you }
        priv.chats++
        priv.messages.you += messages.you
        priv.messages.them += messages.them
        priv.deleted.you += chat.odel
        priv.deleted.them += chat.deleted - chat.odel
        if (first !== null) {
          const year = new Date((first + off) * 1000).getUTCFullYear()
          priv.newPerYear.set(year, (priv.newPerYear.get(year) ?? 0) + 1)
        }
        priv.top.push({
          accountId: c.account_id,
          chatId: c.chat_id,
          person: this.dir.identity(c.peer_user_id),
          title: this.dir.chatTitle(c.account_id, c.chat_id),
          messages,
          deleted: chat.deleted,
          firstMessageAt: first,
          lastMessageAt: last,
        })
        this.calls(c.account_id, c.chat_id, priv.calls)
      }
    }

    const count = (sql: string, ...args: unknown[]) => (this.db.prepare(sql).get(...args) as { c: number }).c
    const media = this.db
      .prepare("SELECT kind, count(*) AS count, coalesce(sum(size), 0) AS bytes FROM media WHERE state = 'stored' GROUP BY kind ORDER BY bytes DESC")
      .all() as { kind: string; count: number; bytes: number }[]
    const pageCount = this.db.pragma('page_count', { simple: true }) as number
    const pageSize = this.db.pragma('page_size', { simple: true }) as number
    const total = (s: SplitCount) => s.you + s.them

    return {
      generatedAt: Date.now(),
      totals: {
        ...totals,
        chats: chats.length,
        people: count('SELECT count(*) AS c FROM users'),
        deletedAccounts: count('SELECT count(*) AS c FROM users WHERE deleted_at IS NOT NULL'),
        wipedChats: count(`SELECT count(*) AS c FROM chats WHERE wiped_at IS NOT NULL${acct}`, ...acctArgs),
        mediaStored: media.reduce((n, r) => n + r.count, 0),
        mediaBytes: media.reduce((n, r) => n + r.bytes, 0),
        dbBytes: pageCount * pageSize,
      },
      months: monthRange(months.keys(), true).map((month) => ({ month, ...(months.get(month) ?? { messages: 0, deleted: 0 }) })),
      heat,
      chatKinds: [...chatKinds].map(([kind, v]) => ({ kind, ...v })).sort((a, b) => b.messages - a.messages),
      messageKinds: [...messageKinds].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count),
      media,
      topChats: groups
        .sort((a, b) => b.messages - a.messages)
        .slice(0, 10)
        .map(({ c, messages, deleted }) => ({
          accountId: c.account_id,
          chatId: c.chat_id,
          kind: c.kind,
          title: this.dir.chatTitle(c.account_id, c.chat_id),
          photoMediaId: c.photo_media_id,
          messages,
          deleted,
        })),
      private: {
        chats: priv.chats,
        messages: priv.messages,
        deleted: priv.deleted,
        edited: priv.edited,
        months: monthRange(priv.months.keys(), true).map((month) => ({ month, ...(priv.months.get(month) ?? split()) })),
        heat: priv.heat,
        newPerYear: [...priv.newPerYear].map(([year, count]) => ({ year, count })).sort((a, b) => a.year - b.year),
        top: priv.top.sort((a, b) => total(b.messages) - total(a.messages)).slice(0, 15),
        calls: priv.calls,
      },
    }
  }
}
