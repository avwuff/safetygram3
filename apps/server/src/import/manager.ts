import fs from 'node:fs'
import path from 'node:path'
import {
  IMPORT_FORMAT_LABELS,
  IMPORT_FORMATS,
  type ImportCandidateDTO,
  type ImportCounts,
  type ImportFormat,
  type ImportJobDTO,
  type ImportProgress,
  type ImportState,
} from '@safetygram/shared'
import { BackupGaps } from '../ingest/backup-gaps.ts'
import { Consolidator } from '../ingest/consolidate.ts'
import type { UserObservation } from '../ingest/merge.ts'
import type { Logger } from '../log.ts'
import type { Services } from '../services.ts'
import { displayName, errMessage, normalizeText } from '../util.ts'
import { detectFormat, scanCandidates } from './detect.ts'
import { openSgV1 } from './sgv1.ts'
import { openSgV2 } from './sgv2.ts'
import { openTgHtml } from './tghtml.ts'
import { openTgJson } from './tgjson.ts'
import { type ImportContext, ImportFormatError, type ImportItem, type ImportReader, type ImportTarget } from './types.ts'
import { isInside } from './util.ts'

export interface StartImport {
  accountId: number
  /** Path inside the imports directory (relative to it, or absolute). */
  path?: string
  /** mongodb:// URI of a running Safetygram v2 database. */
  uri?: string
  database?: string
  /** Override auto-detection. */
  format?: ImportFormat
  /** Start over instead of resuming an interrupted run of the same backup. */
  restart?: boolean
}

interface SourceRow {
  id: number
  account_id: number
  kind: string
  label: string | null
  path: string | null
  state: string
  started_at: number | null
  finished_at: number | null
  options_json: string | null
  progress_json: string | null
  error: string | null
}

export class ImportConflictError extends Error {}

const emptyCounts = (): ImportCounts => ({
  chats: 0,
  chatsNew: 0,
  users: 0,
  messages: 0,
  messagesNew: 0,
  messagesMerged: 0,
  messagesDuplicate: 0,
  deletions: 0,
  mediaCopied: 0,
  mediaAlreadyStored: 0,
  mediaMissing: 0,
  errors: 0,
})

const freshProgress = (): ImportProgress => ({ phase: 'Starting', processed: 0, total: null, counts: emptyCounts(), warnings: [], lastErrors: [] })

const OPENERS: Record<ImportFormat, (t: ImportTarget, tmpDir: string) => Promise<ImportReader>> = {
  sg_v1: openSgV1,
  sg_v2: openSgV2,
  tg_export_json: openTgJson,
  tg_export_html: openTgHtml,
}

/** Records applied per database transaction. */
const CHUNK = 500

/**
 * Runs backup imports as background jobs. Each backup gets a `sources` row
 * (identified by a fingerprint, so importing it again reuses the row); job
 * state and progress live in that row, so a job interrupted by a restart can
 * be resumed from its last checkpoint.
 */
export class ImportManager {
  private readonly svc: Services
  private current: { id: number; abort: AbortController; done: Promise<void>; reason: 'cancel' | 'shutdown' | null } | null = null
  private lastEmit = 0
  private starting = false

  private readonly gaps: BackupGaps

  constructor(svc: Services) {
    this.svc = svc
    this.gaps = new BackupGaps(svc.db)
  }

  /**
   * Once, for backups imported before Safetygram compared backups: look for
   * messages an earlier source had that a later backup is missing. Runs in the
   * background, one backup at a time.
   */
  async recheckOldBackups(): Promise<void> {
    const ids = (
      this.svc.db
        .prepare("SELECT id FROM sources WHERE kind IN ('tg_export_json', 'tg_export_html') AND state = 'done' AND taken_at IS NULL ORDER BY id")
        .all() as { id: number }[]
    ).map((r) => r.id)
    let marked = 0
    for (const id of ids) {
      if (this.current) return // an import is running; it re-checks what it touches, and the rest waits for the next start
      try {
        this.gaps.takenAt(id)
        marked += this.svc.db.transaction(() => this.gaps.recheckSource(id).marked)()
      } catch (e) {
        this.log.warn({ id, err: errMessage(e) }, 'could not compare this backup with earlier ones')
      }
      await new Promise((r) => setImmediate(r))
    }
    if (marked) this.log.info({ backups: ids.length, marked }, 'messages missing from a later backup were marked deleted')
  }

  private _log: Logger | null = null
  private get log(): Logger {
    return (this._log ??= this.svc.log.child({ mod: 'import' }))
  }

  /** At startup: jobs that were running when the process stopped are now interrupted. */
  recover(): void {
    const n = this.svc.db
      .prepare("UPDATE sources SET state = 'interrupted' WHERE kind <> 'live' AND state IN ('running', 'pending')")
      .run().changes
    if (n) this.log.info({ jobs: n }, 'import jobs were interrupted by a restart; they can be resumed from the Import page')
    fs.rmSync(this.tmpRoot(), { recursive: true, force: true })
  }

  private tmpRoot(): string {
    return path.join(this.svc.cfg.dataDir, 'import-tmp')
  }

  // ------------------------------------------------------------------ queries

  list(): ImportJobDTO[] {
    const rows = this.svc.db.prepare("SELECT * FROM sources WHERE kind <> 'live' ORDER BY id DESC").all() as SourceRow[]
    return rows.map((r) => this.dto(r))
  }

  get(id: number): ImportJobDTO | null {
    const r = this.svc.db.prepare("SELECT * FROM sources WHERE id = ? AND kind <> 'live'").get(id) as SourceRow | undefined
    return r ? this.dto(r) : null
  }

  private dto(r: SourceRow): ImportJobDTO {
    const opts = r.options_json ? (JSON.parse(r.options_json) as { path?: string; uri?: string }) : {}
    const progress = r.progress_json ? (JSON.parse(r.progress_json) as ImportProgress) : null
    return {
      id: r.id,
      accountId: r.account_id,
      format: r.kind as ImportFormat,
      label: r.label,
      path: opts.path ?? (opts.uri ? redactUri(opts.uri) : r.path),
      state: r.state as ImportState,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      progress,
      error: r.error,
      subject: r.state === 'done' ? this.subject(r, progress) : null,
    }
  }

  /** The personal chat a single-chat import went into, with its person (for rename/merge offers). */
  private subject(r: SourceRow, progress: ImportProgress | null): ImportJobDTO['subject'] {
    const accountId = r.account_id
    if (progress && !progress.chatIds && progress.counts.chats <= 1) {
      // Imported before chat ids were recorded: look them up once and remember them.
      const found = this.svc.db
        .prepare('SELECT DISTINCT m.chat_id FROM message_sources s JOIN messages m ON m.id = s.message_rowid WHERE s.source_id = ? LIMIT 2')
        .all(r.id) as { chat_id: number }[]
      progress.chatIds = found.map((f) => f.chat_id)
      this.svc.db.prepare('UPDATE sources SET progress_json = ? WHERE id = ?').run(JSON.stringify(progress), r.id)
    }
    const ids = progress?.chatIds
    if (!ids || ids.length !== 1) return null
    const chatId = this.svc.merge.chatId(accountId, ids[0]!)
    const c = this.svc.db.prepare('SELECT kind, peer_user_id FROM chats WHERE account_id = ? AND chat_id = ?').get(accountId, chatId) as
      | { kind: string; peer_user_id: number | null }
      | undefined
    if (!c || !['private', 'secret', 'bot'].includes(c.kind)) return null
    return { chatId, title: this.svc.dir.chatTitle(accountId, chatId), peer: this.svc.dir.identity(c.peer_user_id) }
  }

  /** Backups found in the imports directory. */
  candidates(): ImportCandidateDTO[] {
    const root = this.svc.cfg.importsDir
    const found = scanCandidates(root)
    const jobs = this.svc.db
      .prepare("SELECT id, account_id, state, options_json FROM sources WHERE kind <> 'live' ORDER BY id DESC")
      .all() as { id: number; account_id: number; state: ImportState; options_json: string | null }[]
    return found.map((c) => {
      const job = jobs.find((j) => j.options_json && (JSON.parse(j.options_json) as { path?: string }).path === c.path)
      return {
        ...c,
        label: `${IMPORT_FORMAT_LABELS[c.format]}: ${c.path}`,
        lastJob: job ? { id: job.id, accountId: job.account_id, state: job.state } : null,
      }
    })
  }

  // ------------------------------------------------------------------ control

  /** Start (or resume) an import. Resolves once the job is running. */
  async start(req: StartImport): Promise<ImportJobDTO> {
    if (this.current || this.starting) throw new ImportConflictError('Another import is running. Wait for it to finish or cancel it.')
    this.starting = true
    try {
      return await this.open(req)
    } finally {
      this.starting = false
    }
  }

  private async open(req: StartImport): Promise<ImportJobDTO> {
    const acct = this.svc.db.prepare('SELECT account_id, tg_user_id, label FROM accounts WHERE account_id = ?').get(req.accountId) as
      | { account_id: number; tg_user_id: number | null; label: string }
      | undefined
    if (!acct) throw new ImportFormatError(`Account ${req.accountId} does not exist`)

    const target: ImportTarget = {}
    let relPath: string | undefined
    if (req.uri) {
      if (!/^mongodb(\+srv)?:\/\//.test(req.uri)) throw new ImportFormatError('Only mongodb:// URIs can be imported directly')
      target.uri = req.uri
      target.database = req.database
    } else if (req.path) {
      const root = fs.realpathSync(path.resolve(this.svc.cfg.importsDir))
      const abs = path.resolve(root, req.path)
      if (!fs.existsSync(abs)) throw new ImportFormatError(`Not found: ${req.path}`)
      const real = fs.realpathSync(abs)
      if (!isInside(root, real)) throw new ImportFormatError('Backups must be in the imports folder')
      target.path = real
      relPath = path.relative(root, real).split(path.sep).join('/') || '.'
    } else {
      throw new ImportFormatError('Enter a path or a mongodb:// URI')
    }
    const format = req.format ?? (target.uri ? 'sg_v2' : detectFormat(target.path!))
    if (!format || !IMPORT_FORMATS.includes(format)) throw new ImportFormatError('Backup format not recognized. Choose the format manually.')

    const tmpProbe = path.join(this.tmpRoot(), `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    fs.mkdirSync(tmpProbe, { recursive: true })
    let reader: ImportReader
    try {
      reader = await OPENERS[format](target, tmpProbe)
    } catch (e) {
      fs.rmSync(tmpProbe, { recursive: true, force: true })
      throw e instanceof ImportFormatError ? e : new ImportFormatError(errMessage(e))
    }

    try {
      return this.begin(req, acct, relPath, target, format, reader, tmpProbe)
    } catch (e) {
      await reader.close?.().catch(() => {})
      fs.rmSync(tmpProbe, { recursive: true, force: true })
      throw e
    }
  }

  private begin(
    req: StartImport,
    acct: { tg_user_id: number | null },
    relPath: string | undefined,
    target: ImportTarget,
    format: ImportFormat,
    reader: ImportReader,
    tmpDir: string,
  ): ImportJobDTO {
    const db = this.svc.db
    const options = JSON.stringify({ path: relPath, uri: target.uri, database: target.database, format })
    const existing = db
      .prepare('SELECT * FROM sources WHERE account_id = ? AND kind = ? AND fingerprint = ?')
      .get(req.accountId, format, reader.fingerprint) as SourceRow | undefined
    let id: number
    let progress: ImportProgress
    const resumable = existing && ['interrupted', 'cancelled', 'failed'].includes(existing.state) && !req.restart
    if (existing) {
      id = existing.id
      const prev = existing.progress_json ? (JSON.parse(existing.progress_json) as ImportProgress) : null
      progress = resumable && prev ? { ...prev, warnings: [], lastErrors: prev.lastErrors.slice(-5) } : freshProgress()
      db.prepare("UPDATE sources SET state = 'running', label = ?, path = ?, options_json = ?, progress_json = ?, error = NULL, started_at = ?, finished_at = NULL WHERE id = ?").run(
        reader.label,
        relPath ?? null,
        options,
        JSON.stringify(progress),
        Date.now(),
        id,
      )
    } else {
      progress = freshProgress()
      id = Number(
        db
          .prepare(
            `INSERT INTO sources (account_id, kind, label, path, fingerprint, started_at, state, options_json, progress_json)
             VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
          )
          .run(req.accountId, format, reader.label, relPath ?? null, reader.fingerprint, Date.now(), options, JSON.stringify(progress)).lastInsertRowid,
      )
    }
    const abort = new AbortController()
    const selfRow = acct.tg_user_id
      ? (db.prepare('SELECT first_name, last_name FROM users WHERE user_id = ?').get(acct.tg_user_id) as
          | { first_name: string | null; last_name: string | null }
          | undefined)
      : undefined
    const job = { id, abort, done: Promise.resolve(), reason: null as 'cancel' | 'shutdown' | null }
    this.current = job
    job.done = this.run(id, req.accountId, acct.tg_user_id, selfRow ? displayName(selfRow.first_name, selfRow.last_name) || null : null, reader, tmpDir, progress, abort.signal)
      .catch((e) => this.log.error({ err: errMessage(e), id }, 'import job crashed'))
      .finally(() => {
        if (this.current === job) this.current = null
        fs.rmSync(tmpDir, { recursive: true, force: true })
      })
    this.log.info({ id, format, label: reader.label, resume: resumable ? progress.processed : 0 }, 'import started')
    this.emit(id, true)
    return this.get(id)!
  }

  /** Resume (or re-run) an earlier job with the options it was started with. */
  async resume(id: number, restart = false): Promise<ImportJobDTO> {
    const r = this.svc.db.prepare("SELECT * FROM sources WHERE id = ? AND kind <> 'live'").get(id) as SourceRow | undefined
    if (!r) throw new ImportFormatError(`Import ${id} not found`)
    const o = r.options_json ? (JSON.parse(r.options_json) as { path?: string; uri?: string; database?: string; format?: ImportFormat }) : {}
    return this.start({ accountId: r.account_id, path: o.path, uri: o.uri, database: o.database, format: (o.format ?? r.kind) as ImportFormat, restart })
  }

  cancel(id: number): boolean {
    if (!this.current || this.current.id !== id) return false
    this.current.reason = 'cancel'
    this.current.abort.abort()
    return true
  }

  /** Wait for the running job (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.current) await this.current.done
  }

  /** On shutdown: stop the running job; it stays resumable. */
  async stop(): Promise<void> {
    if (!this.current) return
    this.current.reason = 'shutdown'
    this.current.abort.abort()
    await this.idle()
  }

  // ------------------------------------------------------------------ runner

  private async run(
    id: number,
    accountId: number,
    accountUserId: number | null,
    accountName: string | null,
    reader: ImportReader,
    tmpDir: string,
    progress: ImportProgress,
    signal: AbortSignal,
  ): Promise<void> {
    const { db, merge, media, watcher } = this.svc
    const checkpoint = progress.processed
    let index = 0
    const c = progress.counts
    const noteChat = (chatId: number) => {
      const ids = (progress.chatIds ??= [])
      if (ids.length < 2 && !ids.includes(chatId)) ids.push(chatId)
    }
    const save = () => db.prepare('UPDATE sources SET progress_json = ? WHERE id = ?').run(JSON.stringify(progress), id)
    const fail = (msg: string) => {
      c.errors++
      progress.lastErrors.push(msg)
      if (progress.lastErrors.length > 20) progress.lastErrors.shift()
    }
    const ctx: ImportContext = {
      accountId,
      sourceId: id,
      accountUserId,
      accountName,
      db,
      tmpDir,
      signal,
      skipping: () => index < checkpoint,
      warn: (m) => {
        if (progress.warnings.length < 50 && !progress.warnings.includes(m)) progress.warnings.push(m)
        this.log.warn({ id }, m)
      },
    }
    let batch: Extract<ImportItem, { t: 'user' | 'chat' | 'message' }>[] = []

    const flush = async () => {
      if (batch.length === 0) return
      const items = batch
      batch = []
      const copies: { mediaId: number; path: string }[] = []
      const missing = new Set<number>()
      const deletedUsers: UserObservation[] = []
      const temps: string[] = []
      db.transaction(() => {
        for (const item of items) {
          try {
            // Each record in its own savepoint: a bad record is skipped, not half-applied.
            db.transaction(() => {
              if (item.t === 'user') {
                const obs = merge.observeUser(accountId, id, item.patch, Math.floor(item.at), 'imported')
                c.users++
                if (obs.becameDeleted) deletedUsers.push(obs)
              } else if (item.t === 'chat') {
                const r = merge.observeChat(accountId, id, item.rec, Math.floor(item.at))
                noteChat(item.rec.chatId)
                c.chats++
                if (r.isNew) c.chatsNew++
              } else {
                const rec = item.rec
                if (item.tempFiles) temps.push(...item.tempFiles)
                const res = merge.upsertMessage(accountId, id, rec, rec.date * 1000)
                noteChat(rec.chatId)
                let changed = res.versionAdded || res.mediaIds.length > 0 || !!res.reattributed
                for (const v of item.versions ?? []) if (normalizeText(v.text) && merge.addVersion(res.rowid, id, v.text, v.at, null)) changed = true
                if (res.deletedNow) {
                  c.deletions++
                  changed = true
                }
                c.messages++
                if (res.inserted) c.messagesNew++
                else if (changed) c.messagesMerged++
                else c.messagesDuplicate++
                for (const l of res.links) {
                  if (l.ref.localPath) copies.push({ mediaId: l.mediaId, path: l.ref.localPath })
                  else missing.add(l.mediaId)
                }
              }
            })()
          } catch (e) {
            fail(`${describe(item)}: ${errMessage(e)}`)
          }
        }
      })()
      // Bytes are copied outside the transaction (async, possibly large).
      const done = new Set<number>()
      for (const cp of copies) {
        if (done.has(cp.mediaId)) continue
        done.add(cp.mediaId)
        try {
          const r = await media.storeImported(cp.mediaId, cp.path)
          if (r === 'copied') c.mediaCopied++
          else c.mediaAlreadyStored++
        } catch (e) {
          fail(`media ${path.basename(cp.path)}: ${errMessage(e)}`)
        }
      }
      if (missing.size) {
        const stmt = db.prepare('SELECT state FROM media WHERE id = ?')
        for (const m of missing) {
          if (done.has(m)) continue
          const row = stmt.get(m) as { state: string } | undefined
          if (row?.state === 'stored') c.mediaAlreadyStored++
          else c.mediaMissing++
        }
      }
      for (const t of temps) fs.rmSync(t, { force: true })
      for (const obs of deletedUsers) {
        try {
          // Silent: an old backup showing a deleted account is history, not news.
          watcher.onObservation(accountId, { ...obs, isNew: false, nameChanged: null, usernameChanged: null }, 'imported')
        } catch (e) {
          fail(`deleted account ${obs.userId}: ${errMessage(e)}`)
        }
      }
      progress.processed = index
      save()
      this.emit(id)
      await new Promise((r) => setImmediate(r)) // let HTTP requests through between chunks
    }

    let state: ImportState = 'done'
    let error: string | null = null
    try {
      for await (const item of reader.items(ctx)) {
        if (signal.aborted) break
        if (item.t === 'phase') {
          await flush()
          progress.phase = item.phase
          progress.total = item.total ?? null
          save()
          this.emit(id, true)
          continue
        }
        if (item.t === 'relocate') {
          await flush()
          const r = merge.relocateSourceMessages(accountId, id, item.fromChatId, item.toChatId, item.messageIds)
          if (r.moved || r.dropped) this.log.info({ id, ...item, ...r }, 'moved messages placed elsewhere by an earlier run of this import')
          continue
        }
        if (item.t === 'to-private') {
          await flush()
          const r = new Consolidator(this.svc.db, merge).placeholderToPrivate(accountId, item.chatId, item.peerUserId, item.intoChatId, item.names)
          if (r.converted) this.log.info({ id, ...item, ...r }, 'made a placeholder group into the private chat the backup says it is')
          continue
        }
        if (item.t === 'to-group') {
          await flush()
          if (new Consolidator(this.svc.db, merge).placeholderToGroup(accountId, item.chatId, item.kind, item.title)) {
            this.log.info({ id, ...item }, 'made a placeholder private chat into the group or channel the backup says it is')
          }
          continue
        }
        if (item.t === 'self') {
          if (accountUserId && item.userId !== accountUserId) {
            throw new ImportFormatError(
              `This backup belongs to Telegram user ${item.userId}, but the chosen account is user ${accountUserId}. Pick the matching account.`,
            )
          }
          continue
        }
        if (index < checkpoint) {
          index++
          if (item.t === 'message' && item.tempFiles) for (const t of item.tempFiles) fs.rmSync(t, { force: true })
          continue
        }
        index++
        batch.push(item)
        if (batch.length >= CHUNK) await flush()
      }
      await flush()
      if (signal.aborted) state = this.current?.reason === 'cancel' ? 'cancelled' : 'interrupted'
    } catch (e) {
      try {
        await flush()
      } catch {
        // keep the original error
      }
      state = signal.aborted ? (this.current?.reason === 'cancel' ? 'cancelled' : 'interrupted') : 'failed'
      error = state === 'failed' ? errMessage(e) : null
      if (state === 'failed') this.log.error({ id, err: error }, 'import failed')
    } finally {
      await reader.close?.().catch(() => {})
    }
    progress.phase = state === 'done' ? 'Finished' : state === 'cancelled' ? 'Cancelled' : state === 'interrupted' ? 'Interrupted' : 'Failed'
    if (state === 'done') progress.total = null
    db.prepare('UPDATE sources SET state = ?, finished_at = ?, progress_json = ?, error = ? WHERE id = ?').run(
      state,
      Date.now(),
      JSON.stringify(progress),
      error,
      id,
    )
    const kind = (db.prepare('SELECT kind FROM sources WHERE id = ?').get(id) as { kind: string }).kind
    if (state === 'done' && (kind === 'tg_export_json' || kind === 'tg_export_html')) {
      // Compare with earlier (and later) backups of the same chats.
      try {
        this.gaps.reset(id)
        const r = db.transaction(() => this.gaps.recheckSource(id))()
        c.deletions += r.marked
        if (r.marked) {
          progress.warnings.push(
            `${r.marked} message${r.marked === 1 ? '' : 's'} from earlier backups ${r.marked === 1 ? 'is' : 'are'} missing from this backup and ${r.marked === 1 ? 'was' : 'were'} marked deleted`,
          )
        }
        if (r.cleared) progress.warnings.push(`${r.cleared} message(s) marked deleted are in this backup and are no longer marked deleted`)
        if (r.marked || r.cleared) db.prepare('UPDATE sources SET progress_json = ? WHERE id = ?').run(JSON.stringify(progress), id)
      } catch (e) {
        this.log.warn({ id, err: errMessage(e) }, 'could not compare this backup with earlier ones')
      }
    }
    this.log.info({ id, state, ...c }, 'import finished')
    this.emit(id, true)
  }

  private emit(id: number, force = false): void {
    const t = Date.now()
    if (!force && t - this.lastEmit < 500) return
    this.lastEmit = t
    const job = this.get(id)
    if (job) this.svc.bus.emit({ type: 'import', job })
  }
}

function describe(item: ImportItem): string {
  switch (item.t) {
    case 'user':
      return `user ${item.patch.userId}`
    case 'chat':
      return `chat ${item.rec.chatId}`
    case 'message':
      return `message ${item.rec.chatId}/${item.rec.messageId ?? '?'}`
    default:
      return item.t
  }
}

export function redactUri(uri: string): string {
  return uri.replace(/\/\/([^@/]*)@/, '//***@')
}
