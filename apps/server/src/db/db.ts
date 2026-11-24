import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

export type DB = Database.Database

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations')

export interface OpenOptions {
  /** Megabytes of memory-mapped I/O (0 disables). */
  mmapMb?: number
}

/** Open (or create) the database, apply pragmas and run pending migrations. */
export function openDb(file: string, opts: OpenOptions = {}): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  db.pragma('temp_store = MEMORY')
  db.pragma(`cache_size = -${64 * 1024}`) // 64 MB
  db.pragma(`mmap_size = ${(opts.mmapMb ?? 256) * 1024 * 1024}`)
  migrate(db)
  return db
}

export function migrate(db: DB, dir = MIGRATIONS_DIR): number {
  const current = db.pragma('user_version', { simple: true }) as number
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort()
  let applied = 0
  for (const f of files) {
    const version = Number.parseInt(f, 10)
    if (version <= current) continue
    const sql = fs.readFileSync(path.join(dir, f), 'utf8')
    db.transaction(() => {
      db.exec(sql)
      db.pragma(`user_version = ${version}`)
    })()
    applied++
  }
  return applied
}

/** Run `fn` in a transaction (re-entrant: nested calls join the outer one). */
export function tx<T>(db: DB, fn: () => T): T {
  if (db.inTransaction) return fn()
  return db.transaction(fn)()
}
