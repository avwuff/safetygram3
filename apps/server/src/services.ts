import type { EventService } from './alerts/events.ts'
import type { Bus } from './bus.ts'
import type { Config } from './config.ts'
import type { DB } from './db/db.ts'
import type { AccountWatcher } from './detect/accounts.ts'
import type { Directory } from './directory.ts'
import type { MergeEngine } from './ingest/merge.ts'
import type { Logger } from './log.ts'
import type { MediaService } from './media/service.ts'
import type { SettingsStore } from './settings.ts'

/** Shared singletons, created once in main.ts. */
export interface Services {
  cfg: Config
  db: DB
  log: Logger
  settings: SettingsStore
  merge: MergeEngine
  media: MediaService
  events: EventService
  dir: Directory
  bus: Bus
  watcher: AccountWatcher
}
