import type { ImportFormat } from '@safetygram/shared'
import type { DB } from '../db/db.ts'
import type { ChatRecord, MessageRecord, UserPatch } from '../ingest/types.ts'

/**
 * What an importer yields. Items come in a deterministic order, so the number
 * of items already applied is a valid resume checkpoint.
 */
export type ImportItem =
  /** The backup's owner (decides which messages are outgoing). Not counted. */
  | { t: 'self'; userId: number; name?: string | null }
  /** Start of a new phase (for progress display). Not counted. */
  | { t: 'phase'; phase: string; total?: number | null }
  /**
   * Move the messages only this import knows from one chat to another (an
   * earlier run of it placed the chat elsewhere). Idempotent. Not counted.
   */
  | { t: 'relocate'; fromChatId: number; toChatId: number; /** Only these messages (tdlib ids), not all. */ messageIds?: number[] }
  /**
   * A group an import made up is the private chat with `peerUserId` (the
   * backup says so): it becomes that chat, merged into `intoChatId`.
   * Idempotent. Not counted.
   */
  | { t: 'to-private'; chatId: number; intoChatId: number; peerUserId: number; /** Names the backup shows the person under. */ names: string[] }
  /** A private chat an import made up is a group or channel (the backup says so). Idempotent. Not counted. */
  | { t: 'to-group'; chatId: number; kind: 'basic_group' | 'channel'; title: string }
  /** `at` is unix ms: when the backup saw this identity. */
  | { t: 'user'; patch: UserPatch; at: number }
  | { t: 'chat'; rec: ChatRecord; at: number }
  | {
      t: 'message'
      rec: MessageRecord
      /** Further text versions (edits) with their unix-ms timestamps. */
      versions?: { text: string | null; at: number }[]
      /** Scratch files backing `rec.media[].localPath`, removed once copied. */
      tempFiles?: string[]
    }

/** Where the backup lives. */
export interface ImportTarget {
  /** Absolute path (file or directory). */
  path?: string
  /** mongodb:// URI (Safetygram v2 only). */
  uri?: string
  /** Database name for `uri` (default: "safetygram"). */
  database?: string
}

export interface ImportContext {
  accountId: number
  /** This import's `sources` row. */
  sourceId: number
  /** The target account's own Telegram user id, if it is logged in. */
  accountUserId: number | null
  /** The target account's own display name, if known (HTML exports match senders by name). */
  accountName: string | null
  /** Read-only lookups (e.g. matching names to known chats). */
  db: DB
  /** Writable scratch directory for this job (removed afterwards). */
  tmpDir: string
  signal: AbortSignal
  /** True while the runner is skipping items already applied by an earlier run. */
  skipping(): boolean
  warn(message: string): void
}

export interface ImportReader {
  format: ImportFormat
  /** Human label, e.g. the exported chat's name. */
  label: string
  /** Identifies this backup, so importing it again reuses its source row. */
  fingerprint: Buffer
  items(ctx: ImportContext): AsyncGenerator<ImportItem>
  close?(): Promise<void>
}

/** Thrown when a backup is not in the expected format or is unusable. */
export class ImportFormatError extends Error {}
