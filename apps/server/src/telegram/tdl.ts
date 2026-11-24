import os from 'node:os'
import * as tdl from 'tdl'
import { getTdjson } from 'prebuilt-tdlib'

let configured = false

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
      use_secret_chats: true,
      system_language_code: 'en',
      device_model: o.deviceModel,
      system_version: `${os.type()} ${os.release()}`,
      application_version: o.appVersion,
    },
  })
}
