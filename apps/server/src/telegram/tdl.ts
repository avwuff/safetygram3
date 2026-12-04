import os from 'node:os'
import * as tdl from 'tdl'
import { getTdjson } from 'prebuilt-tdlib'
import type { Config } from '../config.ts'
import { levelIncludes, type Logger } from '../log.ts'

let configured = false

/**
 * Route tdlib's internal log into ours. Verbosity follows the more detailed of
 * SAFETYGRAM_LOG_LEVEL and the Logs page level (errors at info, warnings at
 * debug, tdlib info at trace) unless SAFETYGRAM_TDLIB_VERBOSITY (0-5) overrides it.
 */
export function configureTdlib(cfg: Pick<Config, 'logLevel' | 'logPanelLevel'>, log: Logger): void {
  if (configured) return
  const override = process.env.SAFETYGRAM_TDLIB_VERBOSITY
  const wants = (at: string) => levelIncludes(cfg.logLevel, at) || levelIncludes(cfg.logPanelLevel || 'debug', at)
  const verbosity = override !== undefined && override !== '' ? Number(override) : wants('trace') ? 3 : wants('debug') ? 2 : 1
  tdl.configure({ tdjson: getTdjson(), verbosityLevel: verbosity })
  // Send tdlib's log only through the callback below (not raw to stderr).
  tdl.execute({ _: 'setLogStream', log_stream: { _: 'logStreamEmpty' } })
  tdl.setLogMessageCallback(verbosity, (level, message) => {
    const msg = message.trim()
    // tdlib's "warnings" (2) are mostly routine connection chatter.
    if (level === 0) log.error({ tdlibLevel: level }, msg)
    else if (level === 1) log.warn({ tdlibLevel: level }, msg)
    else log.debug({ tdlibLevel: level }, msg)
  })
  configured = true
  log.debug({ verbosity }, 'tdlib configured')
}

export interface TdClientOptions {
  apiId: number
  apiHash: string
  databaseDirectory: string
  filesDirectory: string
  databaseEncryptionKey: string
  deviceModel: string
  appVersion: string
}

export function createTdClient(o: TdClientOptions): tdl.Client {
  if (!configured) {
    tdl.configure({ tdjson: getTdjson(), verbosityLevel: 1 })
    configured = true
  }
  return tdl.createClient({
    apiId: o.apiId,
    apiHash: o.apiHash,
    databaseDirectory: o.databaseDirectory,
    filesDirectory: o.filesDirectory,
    databaseEncryptionKey: o.databaseEncryptionKey,
    tdlibParameters: {
      use_file_database: true,
      use_chat_info_database: true,
      // Required: tdlib only reports deletions for messages it has stored.
      use_message_database: true,
      // Off: with secret chats on, tdlib accepts every incoming secret chat on
      // this device, and the person could no longer open it on their phone.
      use_secret_chats: false,
      system_language_code: 'en',
      device_model: o.deviceModel,
      system_version: `${os.type()} ${os.release()}`,
      application_version: o.appVersion,
    },
  })
}
