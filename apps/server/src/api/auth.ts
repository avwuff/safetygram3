import crypto from 'node:crypto'
import { hash, verify } from '@node-rs/argon2'
import type { DB } from '../db/db.ts'
import type { SettingsStore } from '../settings.ts'
import { now, sha256 } from '../util.ts'

export const SESSION_COOKIE = 'sg_session'
const SESSION_TTL = 30 * 86_400_000
const PASSWORD_KEY = 'auth.password_hash'
/** An address's failed attempts are forgotten this long after its last one. */
const FAILURE_MEMORY = 3_600_000
/** At most this many addresses are tracked (oldest dropped first), so the map can't grow without bound. */
const MAX_TRACKED_ADDRESSES = 10_000
/** Wrong passwords allowed per window from all addresses together. */
const GLOBAL_MAX_FAILURES = 30
const GLOBAL_WINDOW = 60_000

/** Single admin password + server-side sessions (only token hashes are stored). */
export class Auth {
  private failures = new Map<string, { count: number; until: number; last: number }>()
  /** Times of the last GLOBAL_MAX_FAILURES wrong passwords, from any address (oldest first). */
  private recentFailures: number[] = []
  private readonly db: DB
  private readonly settings: SettingsStore

  constructor(db: DB, settings: SettingsStore) {
    this.db = db
    this.settings = settings
  }

  get setupRequired(): boolean {
    return this.settings.getInternal(PASSWORD_KEY) === null
  }

  async setPassword(password: string): Promise<void> {
    if (password.length < 8) throw new Error('Password must be at least 8 characters')
    this.settings.setInternal(PASSWORD_KEY, await hash(password))
    this.db.prepare('DELETE FROM web_sessions').run() // force re-login everywhere
  }

  /**
   * Seconds the caller must wait before trying again (brute-force throttle):
   * per address, plus a cap on failures from all addresses together, so
   * spreading guesses over many addresses doesn't get around it.
   */
  retryAfter(ip: string): number {
    const t = now()
    const f = this.failures.get(ip)
    const own = f && f.until > t ? f.until - t : 0
    const oldest = this.recentFailures[0]
    const all = this.recentFailures.length >= GLOBAL_MAX_FAILURES && oldest !== undefined ? oldest + GLOBAL_WINDOW - t : 0
    const wait = Math.max(own, all)
    return wait > 0 ? Math.ceil(wait / 1000) : 0
  }

  async checkPassword(password: string, ip: string): Promise<boolean> {
    const stored = this.settings.getInternal(PASSWORD_KEY)
    const ok = stored !== null && (await verify(stored, password).catch(() => false))
    if (ok) this.failures.delete(ip)
    else this.recordFailure(ip)
    return ok
  }

  private recordFailure(ip: string): void {
    const t = now()
    const prev = this.failures.get(ip)
    const f = prev && t - prev.last < FAILURE_MEMORY ? prev : { count: 0, until: 0, last: 0 }
    f.count++
    f.last = t
    f.until = t + Math.min(2 ** f.count, 300) * 1000
    // Re-insert so the map stays ordered by last failure (oldest first).
    this.failures.delete(ip)
    this.failures.set(ip, f)
    if (this.failures.size > MAX_TRACKED_ADDRESSES) {
      for (const [k, v] of this.failures) {
        if (this.failures.size <= MAX_TRACKED_ADDRESSES && t - v.last < FAILURE_MEMORY) break
        this.failures.delete(k)
      }
    }
    this.recentFailures.push(t)
    if (this.recentFailures.length > GLOBAL_MAX_FAILURES) this.recentFailures.shift()
  }

  createSession(ip: string, userAgent: string | undefined): string {
    const token = crypto.randomBytes(32).toString('base64url')
    this.db
      .prepare('INSERT INTO web_sessions (token_hash, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?)')
      .run(sha256(token), now(), now() + SESSION_TTL, ip, userAgent?.slice(0, 300) ?? null)
    return token
  }

  /** Validate and slide the expiry. */
  validate(token: string | undefined): boolean {
    if (!token) return false
    const h = sha256(token)
    const row = this.db.prepare('SELECT expires_at FROM web_sessions WHERE token_hash = ?').get(h) as { expires_at: number } | undefined
    if (!row || row.expires_at < now()) return false
    if (row.expires_at - now() < SESSION_TTL - 86_400_000) {
      this.db.prepare('UPDATE web_sessions SET expires_at = ? WHERE token_hash = ?').run(now() + SESSION_TTL, h)
    }
    return true
  }

  destroy(token: string | undefined): void {
    if (token) this.db.prepare('DELETE FROM web_sessions WHERE token_hash = ?').run(sha256(token))
  }

  sessions(): { createdAt: number; expiresAt: number; ip: string | null; userAgent: string | null }[] {
    return (
      this.db.prepare('SELECT created_at, expires_at, ip, user_agent FROM web_sessions WHERE expires_at > ? ORDER BY created_at DESC').all(now()) as {
        created_at: number
        expires_at: number
        ip: string | null
        user_agent: string | null
      }[]
    ).map((s) => ({ createdAt: s.created_at, expiresAt: s.expires_at, ip: s.ip, userAgent: s.user_agent }))
  }

  purgeExpired(): void {
    this.db.prepare('DELETE FROM web_sessions WHERE expires_at < ?').run(now())
  }
}
