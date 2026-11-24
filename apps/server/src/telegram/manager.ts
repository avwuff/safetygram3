import path from 'node:path'
import type { AccountDTO, AccountState } from '@safetygram/shared'
import type { Services } from '../services.ts'
import { errMessage, now } from '../util.ts'
import { type AccountRow, AccountRuntime } from './account.ts'

export class NotFoundError extends Error {}

/** Owns one AccountRuntime per Telegram account. */
export class AccountManager {
  private runtimes = new Map<number, AccountRuntime>()
  private readonly svc: Services

  constructor(svc: Services) {
    this.svc = svc
  }

  private rows(): AccountRow[] {
    return this.svc.db.prepare('SELECT * FROM accounts ORDER BY account_id').all() as AccountRow[]
  }

  private rowOf(id: number): AccountRow {
    const r = this.svc.db.prepare('SELECT * FROM accounts WHERE account_id = ?').get(id) as AccountRow | undefined
    if (!r) throw new NotFoundError(`account ${id} not found`)
    return r
  }

  private runtimeFor(row: AccountRow): AccountRuntime {
    let rt = this.runtimes.get(row.account_id)
    if (!rt) {
      rt = new AccountRuntime(this.svc, row, () => this.svc.bus.emit({ type: 'account', account: this.dto(row.account_id) }))
      this.runtimes.set(row.account_id, rt)
    }
    return rt
  }

  async startAll(): Promise<void> {
    const rows = this.rows()
    if (rows.length === 0) this.svc.log.info('no Telegram accounts yet: add one under Accounts in the web UI')
    for (const row of rows) {
      if (row.state !== 'active' && row.state !== 'setup') {
        this.svc.log.info({ account: row.account_id, state: row.state }, 'account not started (paused or signed out)')
        continue
      }
      this.svc.log.info({ account: row.account_id, label: row.label }, 'starting Telegram session')
      await this.runtimeFor(row)
        .start()
        .catch((e) => this.svc.log.error({ account: row.account_id, err: errMessage(e) }, 'failed to start account'))
    }
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.runtimes.values()].map((r) => r.stop()))
  }

  get(id: number): AccountRuntime {
    return this.runtimeFor(this.rowOf(id))
  }

  dto(id: number): AccountDTO {
    const row = this.rowOf(id)
    const rt = this.runtimes.get(id)
    const me = row.tg_user_id ? this.svc.dir.identity(row.tg_user_id) : null
    return {
      id: row.account_id,
      label: row.label,
      tgUserId: row.tg_user_id,
      phone: row.phone,
      displayName: me?.displayName ?? null,
      state: row.state as AccountState,
      auth: rt?.auth ?? { step: 'closed' },
      createdAt: row.created_at,
    }
  }

  list(): AccountDTO[] {
    return this.rows().map((r) => this.dto(r.account_id))
  }

  async create(label: string): Promise<AccountDTO> {
    const info = this.svc.db
      .prepare("INSERT INTO accounts (label, state, tdlib_dir, created_at) VALUES (?, 'setup', '', ?)")
      .run(label, now())
    const id = Number(info.lastInsertRowid)
    this.svc.db.prepare('UPDATE accounts SET tdlib_dir = ? WHERE account_id = ?').run(path.join(this.svc.cfg.dataDir, 'tdlib', String(id)), id)
    this.svc.merge.liveSource(id)
    await this.get(id).start()
    return this.dto(id)
  }

  rename(id: number, label: string): AccountDTO {
    this.rowOf(id)
    this.svc.db.prepare('UPDATE accounts SET label = ? WHERE account_id = ?').run(label, id)
    return this.dto(id)
  }

  async pause(id: number): Promise<AccountDTO> {
    await this.get(id).stop()
    this.svc.db.prepare("UPDATE accounts SET state = 'paused' WHERE account_id = ?").run(id)
    return this.dto(id)
  }

  async resume(id: number): Promise<AccountDTO> {
    const row = this.rowOf(id)
    this.svc.db.prepare('UPDATE accounts SET state = ? WHERE account_id = ?').run(row.tg_user_id ? 'active' : 'setup', id)
    await this.get(id).start()
    return this.dto(id)
  }

  async logout(id: number): Promise<AccountDTO> {
    await this.get(id).logout()
    return this.dto(id)
  }
}
