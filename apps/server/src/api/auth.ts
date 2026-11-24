import crypto from 'node:crypto'
import { hash, verify } from '@node-rs/argon2'
import type { DB } from '../db/db.ts'
import type { SettingsStore } from '../settings.ts'
import { now, sha256 } from '../util.ts'

export const SESSION_COOKIE = 'sg_session'
const SESSION_TTL = 30 * 86_400_000
const PASSWORD_KEY = 'auth.password_hash'

/** Single admin password + server-side sessions (only token hashes are stored). */
export class Auth {
  private failures = new Map<string, { count: number; until: number }>()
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

  /** Seconds the caller must wait before trying again (brute-force throttle). */
  retryAfter(ip: string): number {
    const f = this.failures.get(ip)
    return f && f.until > now() ? Math.ceil((f.until - now()) / 1000) : 0
  }

  async checkPassword(password: string, ip: string): Promise<boolean> {
    const stored = this.settings.getInternal(PASSWORD_KEY)
    const ok = stored !== null && (await verify(stored, password).catch(() => false))
    if (ok) {
      this.failures.delete(ip)
    } else {
      const f = this.failures.get(ip) ?? { count: 0, until: 0 }
      f.count++
      f.until = now() + Math.min(2 ** f.count, 300) * 1000
      this.failures.set(ip, f)
    }
    return ok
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
