import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AlertSender } from '../src/alerts/channels.ts'
import { EventService } from '../src/alerts/events.ts'
import { Bus } from '../src/bus.ts'
import { loadConfig } from '../src/config.ts'
import { openDb, type DB } from '../src/db/db.ts'
import { AccountWatcher } from '../src/detect/accounts.ts'
import { Directory } from '../src/directory.ts'
import { MergeEngine } from '../src/ingest/merge.ts'
import { silentLogger } from '../src/log.ts'
import { MediaService } from '../src/media/service.ts'
import { MediaStore } from '../src/media/store.ts'
import type { Services } from '../src/services.ts'
import { SettingsStore } from '../src/settings.ts'

export function testDb(): DB {
  const db = openDb(':memory:', { mmapMb: 0 })
  db.prepare("INSERT INTO accounts (account_id, label, state, tdlib_dir, created_at) VALUES (1, 'Test', 'active', '/tmp/td1', 0)").run()
  db.prepare("INSERT INTO accounts (account_id, label, state, tdlib_dir, created_at) VALUES (2, 'Second', 'active', '/tmp/td2', 0)").run()
  return db
}

/**
 * A private copy of the demo archive (demo/snapshot: made-up people, chats,
 * media, edits, deletions, calls and alerts; see demo/README.md), with pending
 * migrations applied. Its media folder is copied too.
 */
export function demoDb(): { db: DB; dataDir: string; mediaDir: string } {
  const snapshot = path.resolve(import.meta.dirname, '../../../demo/snapshot')
  const dataDir = tempDir('sg-demo-')
  fs.cpSync(snapshot, dataDir, { recursive: true })
  return { db: openDb(path.join(dataDir, 'safetygram.db'), { mmapMb: 0 }), dataDir, mediaDir: path.join(dataDir, 'media') }
}

export function importSource(db: DB, accountId = 1, kind = 'tg_export_json'): number {
  return Number(
    db.prepare("INSERT INTO sources (account_id, kind, label, state) VALUES (?, ?, 'test import', 'running')").run(accountId, kind).lastInsertRowid,
  )
}

/** A controllable clock for deterministic tests. */
export function fakeClock(start = 1_700_000_000_000) {
  let t = start
  const clock = () => t
  clock.advance = (ms: number) => {
    t += ms
  }
  clock.set = (ms: number) => {
    t = ms
  }
  return clock
}

export function tempDir(prefix = 'sg-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export interface SentAlert {
  url: string
  body: string
}

/** Full service graph over an in-memory DB, with alert HTTP calls captured. */
export function testServices(opts: { clock?: () => number } = {}): Services & { sent: SentAlert[]; mediaRoot: string } {
  const db = testDb()
  const log = silentLogger
  const mediaRoot = tempDir('sg-media-')
  const cfg = { ...loadConfig({}), dataDir: tempDir('sg-data-'), mediaDir: mediaRoot }
  const settings = new SettingsStore(db)
  const dir = new Directory(db)
  const bus = new Bus()
  const merge = new MergeEngine(db, opts.clock)
  const media = new MediaService(db, new MediaStore(mediaRoot), settings, log, { clock: opts.clock })
  const sent: SentAlert[] = []
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body ?? '') })
    return new Response('{"ok":true,"result":[]}', { status: 200 })
  }) as typeof fetch
  const events = new EventService(db, dir, settings, bus, new AlertSender(log, fakeFetch), log, opts.clock)
  const watcher = new AccountWatcher(db, dir, settings, events, media, log, opts.clock)
  return { cfg, db, log, settings, merge, media, events, dir, bus, watcher, sent, mediaRoot }
}

/** Turn on Telegram bot alerts in settings (so `sent` captures them). */
export function enableBotAlerts(svc: Services): void {
  const g = svc.settings.getGlobal()
  svc.settings.setGlobal({ ...g, alerts: { ...g.alerts, telegramBot: { ...g.alerts.telegramBot, enabled: true, token: 'TEST:TOKEN', chatId: '42' } } })
}

/** Wait until queued promises/timers settle. */
export const flush = () => new Promise((r) => setImmediate(r))
