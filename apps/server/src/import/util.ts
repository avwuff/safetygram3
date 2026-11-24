import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { UserPatch } from '../ingest/types.ts'

/**
 * Identify a backup by its files' sizes and their first and last MiB (cheap
 * even for multi-GB files, and stable as long as the backup is unchanged).
 */
export async function filesFingerprint(format: string, files: string[]): Promise<Buffer> {
  const h = crypto.createHash('sha256').update(format)
  const CHUNK = 1024 * 1024
  for (const f of [...files].sort()) {
    const st = await fs.promises.stat(f)
    h.update(`|${path.basename(f)}|${st.size}|`)
    const fd = await fs.promises.open(f, 'r')
    try {
      const head = Buffer.alloc(Math.min(CHUNK, st.size))
      await fd.read(head, 0, head.length, 0)
      h.update(head)
      if (st.size > CHUNK) {
        const tail = Buffer.alloc(Math.min(CHUNK, st.size - CHUNK))
        await fd.read(tail, 0, tail.length, st.size - tail.length)
        h.update(tail)
      }
    } finally {
      await fd.close()
    }
  }
  return h.digest().subarray(0, 16)
}

export const textFingerprint = (format: string, s: string): Buffer => crypto.createHash('sha256').update(`${format}|${s}`).digest().subarray(0, 16)

/** 32-bit FNV-1a: stable small hash for synthetic ids. */
export function hash32(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * Synthetic ids for chats and people that a backup names but doesn't identify
 * (HTML exports). Kept far outside Telegram's id ranges.
 */
export const SYNTHETIC_CHAT_BASE = -9_000_000_000_000
export const SYNTHETIC_USER_BASE = 8_000_000_000_000
export const syntheticChatId = (key: string): number => SYNTHETIC_CHAT_BASE - hash32(key)
export const syntheticUserId = (key: string): number => SYNTHETIC_USER_BASE + hash32(key)

/** Is `p` a non-empty regular file? */
export function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

export function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve a media path from an export relative to its base directory, refusing
 * anything that escapes it. Returns null when the file is not there.
 */
export function resolveExportFile(baseDir: string, rel: string | null | undefined): string | null {
  if (!rel || typeof rel !== 'string') return null
  if (/^\(?file not included/i.test(rel) || rel.startsWith('(')) return null
  let decoded = rel
  try {
    decoded = decodeURIComponent(rel)
  } catch {
    // keep as is
  }
  const full = path.resolve(baseDir, decoded)
  const rootWithSep = path.resolve(baseDir) + path.sep
  if (!full.startsWith(rootWithSep)) return null
  return isFile(full) ? full : null
}

/** Is `child` inside (or equal to) `parent`? Both must be absolute. */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Parse a Sequelize/SQLite date ("2019-08-10 12:34:56.789 +00:00"), ISO string or number into unix ms. */
export function parseLooseDate(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number') return v < 1e11 ? v * 1000 : v
  if (v instanceof Date) return v.getTime()
  const s = String(v).trim()
  if (/^\d+$/.test(s)) return parseLooseDate(Number(s))
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(s)
  if (m) {
    const tz = m[3] ? (m[3] === 'Z' ? 'Z' : m[3].includes(':') ? m[3] : `${m[3].slice(0, 3)}:${m[3].slice(3)}`) : 'Z'
    const t = Date.parse(`${m[1]}T${m[2]}${tz}`)
    return Number.isNaN(t) ? null : t
  }
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : t
}

export const blankToNull = (s: string | null | undefined): string | null => (s && s.trim() ? s : null)

/** Split "First Last" into parts the way Telegram shows them. */
export function splitName(name: string): { firstName: string; lastName: string | null } {
  const t = name.trim()
  const i = t.indexOf(' ')
  return i < 0 ? { firstName: t, lastName: null } : { firstName: t.slice(0, i), lastName: t.slice(i + 1).trim() || null }
}

/**
 * Name fields for a user known to a backup only by display name. If the name
 * matches what is already known (however it is split into first/last), the
 * names are left alone so no spurious "name changed" history is recorded.
 */
export function namePatch(
  db: { prepare(sql: string): { get(...a: unknown[]): unknown } },
  userId: number,
  name: string | null | undefined,
): { firstName?: string; lastName?: string | null } {
  const n = (name ?? '').trim()
  if (!n || n === 'Deleted Account') return {}
  const u = db.prepare('SELECT first_name, last_name FROM users WHERE user_id = ?').get(userId) as
    | { first_name: string | null; last_name: string | null }
    | undefined
  if (u && [u.first_name, u.last_name].filter((s) => s && s.trim()).join(' ').trim() === n) return {}
  return splitName(n)
}

/**
 * Old Safetygram versions keep a user's phone, names and bio in separate
 * tables. Fold them into one cumulative patch per (user, time) so each point
 * in the user's history becomes a single complete snapshot.
 */
export function userTimeline(events: { at: number; patch: UserPatch }[]): { at: number; patch: UserPatch }[] {
  const byUser = new Map<number, { at: number; patch: UserPatch }[]>()
  for (const e of events) {
    const list = byUser.get(e.patch.userId) ?? []
    list.push(e)
    byUser.set(e.patch.userId, list)
  }
  const out: { at: number; patch: UserPatch }[] = []
  for (const list of byUser.values()) {
    list.sort((a, b) => a.at - b.at)
    let acc: UserPatch = { userId: list[0]!.patch.userId }
    for (let i = 0; i < list.length; i++) {
      const e = list[i]!
      const defined = Object.fromEntries(Object.entries(e.patch).filter(([, v]) => v !== undefined)) as Partial<UserPatch>
      acc = { ...acc, ...defined }
      if (i + 1 < list.length && list[i + 1]!.at === e.at) continue
      out.push({ at: e.at, patch: { ...acc } })
    }
  }
  return out.sort((a, b) => a.at - b.at || a.patch.userId - b.patch.userId)
}
