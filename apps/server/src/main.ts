import { AlertSender } from './alerts/channels.ts'
import { EventService } from './alerts/events.ts'
import { buildServer } from './api/server.ts'
import { Bus } from './bus.ts'
import { loadConfig } from './config.ts'
import { openDb } from './db/db.ts'
import { AccountWatcher } from './detect/accounts.ts'
import { Directory } from './directory.ts'
import { ImportManager } from './import/manager.ts'
import { MergeEngine } from './ingest/merge.ts'
import { createLogger, normalizeLevel } from './log.ts'
import { runPreflight } from './preflight.ts'
import { MediaService } from './media/service.ts'
import { MediaStore } from './media/store.ts'
import type { Services } from './services.ts'
import { SettingsStore } from './settings.ts'
import { AccountManager } from './telegram/manager.ts'
import { configureTdlib } from './telegram/tdl.ts'

async function main(): Promise<void> {
  const cfg = loadConfig()
  const log = createLogger({ level: cfg.logLevel, panelLevel: cfg.logPanelLevel })
  log.info({ dataDir: cfg.dataDir, mediaDir: cfg.mediaDir, logLevel: normalizeLevel(cfg.logLevel), logPanelLevel: normalizeLevel(cfg.logPanelLevel, 'debug') }, 'starting Safetygram')
  if (!cfg.tgApiId || !cfg.tgApiHash) log.warn('TG_API_ID / TG_API_HASH are not set: Telegram accounts cannot connect')
  runPreflight(cfg, log)

  const db = openDb(cfg.dbFile)
  const settings = new SettingsStore(db)
  const dir = new Directory(db)
  const bus = new Bus()
  const merge = new MergeEngine(db)
  const media = new MediaService(db, new MediaStore(cfg.mediaDir), settings, log.child({ mod: 'media' }))
  const events = new EventService(db, dir, settings, bus, new AlertSender(log.child({ mod: 'alerts' })), log.child({ mod: 'events' }))
  const watcher = new AccountWatcher(db, dir, settings, events, media, log.child({ mod: 'watcher' }))
  const svc: Services = { cfg, db, log, settings, merge, media, events, dir, bus, watcher }

  const accounts = new AccountManager(svc)
  configureTdlib(cfg, log.child({ mod: 'tdlib' }))
  const imports = new ImportManager(svc)
  imports.recover()
  const app = await buildServer({ svc, accounts, imports })
  await app.listen({ host: cfg.listenHost, port: cfg.listenPort })
  log.info(`web UI listening on http://${cfg.listenHost}:${cfg.listenPort}`)

  media.startSweeper()
  events.startDigest()
  await accounts.startAll()
  void imports.recheckOldBackups()

  let stopping = false
  const shutdown = async (signal: string) => {
    if (stopping) return
    stopping = true
    log.info({ signal }, 'shutting down')
    const force = setTimeout(() => process.exit(1), 25_000)
    force.unref()
    try {
      await imports.stop() // the job is marked interrupted and can be resumed
      await app.close()
      media.stopSweeper()
      events.stop()
      await accounts.stopAll() // lets tdlib close its databases cleanly
      db.close()
    } finally {
      process.exit(0)
    }
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
