import crypto from 'node:crypto'
import zlib from 'node:zlib'

export const now = (): number => Date.now()
export const nowSec = (): number => Math.floor(Date.now() / 1000)

export function sha256(data: string | Buffer): Buffer {
  return crypto.createHash('sha256').update(data).digest()
}

/** Short stable hash used for snapshot change detection and fingerprints. */
export function hash16(data: string): Buffer {
  return sha256(data).subarray(0, 16)
}

export function packJson(value: unknown): Buffer | null {
  if (value === undefined || value === null) return null
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify(value)))
}

export function unpackJson<T = unknown>(blob: Buffer | null | undefined): T | null {
  if (!blob) return null
  return JSON.parse(zlib.zstdDecompressSync(blob).toString('utf8')) as T
}

export function normalizeText(text: string | null | undefined): string {
  return (text ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
}

/** Wait `ms`; resolves early (without error) if `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** Telegram server message id → tdlib message id. */
export const serverToTdMessageId = (serverId: number): number => serverId * 2 ** 20
export const tdToServerMessageId = (tdId: number): number => Math.floor(tdId / 2 ** 20)

/** tdlib chat id helpers. */
/**
 * Two copies of one message: dates equal (±2 s), or off by whole quarter hours
 * up to 14 h (old exports without a time zone). The shift in seconds, or null.
 */
export function timeShift(diff: number): number | null {
  if (Math.abs(diff) <= 2) return 0
  if (Math.abs(diff) > 14 * 3600 + 2) return null
  const q = Math.round(diff / 900) * 900
  return Math.abs(diff - q) <= 2 ? q : null
}

/** A name for comparing: no accents, case or punctuation ("José O'Neil" → "jose o neil"). */
export function normalizeName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

export const TD_CHANNEL_OFFSET = -1_000_000_000_000
export const TD_SECRET_OFFSET = -2_000_000_000_000
export const channelIdToChatId = (channelId: number): number => TD_CHANNEL_OFFSET - channelId
export const basicGroupIdToChatId = (groupId: number): number => -groupId

export function displayName(first: string | null | undefined, last: string | null | undefined, username?: string | null): string {
  const name = [first, last].filter((s) => s && s.trim()).join(' ').trim()
  if (name) return name
  if (username) return `@${username}`
  return 'Unknown user'
}

/** Names Telegram clients render for deleted accounts; never store these as real names. */
export function isPlaceholderName(first: string | null | undefined, last: string | null | undefined): boolean {
  const name = [first, last].filter(Boolean).join(' ').trim().toLowerCase()
  return name === '' || name === 'deleted account'
}

export function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message)
  return String(e)
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[b.length]!
}

/**
 * Two display names that are likely one person: the same name compared
 * loosely ("Dana Smith" / "dana smith 🦊"), one a shorter form of the other
 * ("Dana" / "Dana Smith" / "Dana S."), or a small typo ("Jon Smith" / "John
 * Smith").
 */
export function similarNames(a: string, b: string): boolean {
  const x = normalizeName(a).split(' ').filter(Boolean)
  const y = normalizeName(b).split(' ').filter(Boolean)
  if (!x.length || !y.length) return false
  const s = x.join(' ')
  const t = y.join(' ')
  if (s === t) return true
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  const sameWord = (p: string, q: string) => p === q || (p.length === 1 && q.startsWith(p)) || (q.length === 1 && p.startsWith(q))
  if (short[0] === long[0] && short[0]!.length >= 2 && short.every((w, i) => sameWord(w, long[i]!))) return true
  const len = Math.min(s.length, t.length)
  const d = editDistance(s, t)
  return (len >= 4 && d <= 1) || (len >= 8 && d <= 2)
}
