import { pino, type Logger } from 'pino'
import type { LogEntryDTO, LogLevel } from '@safetygram/shared'

export type { Logger }

const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']
const LEVEL_NUM: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: Infinity }

/** Accepts e.g. "debug", "DEBUG", "'debug'"; unknown values fall back to `fallback`. */
export function normalizeLevel(raw: string | undefined, fallback = 'info'): string {
  const v = (raw ?? '').trim().replace(/^['"]|['"]$/g, '').toLowerCase()
  return LEVELS.includes(v) ? v : fallback
}

/** True if a logger set to `level` writes lines at `at`. */
export function levelIncludes(level: string, at: string): boolean {
  return (LEVEL_NUM[normalizeLevel(level)] ?? 30) <= (LEVEL_NUM[at] ?? 30)
}

function levelName(n: number): LogLevel {
  if (n >= 50) return 'error'
  if (n >= 40) return 'warn'
  if (n >= 30) return 'info'
  if (n >= 20) return 'debug'
  return 'trace'
}

/** Fields pino adds to every line, or that have their own column on the Logs page. */
const DROP = new Set(['level', 'time', 'msg', 'pid', 'hostname', 'mod', 'account'])

/**
 * The most recent log lines, kept in memory for the Logs page. Lines are
 * numbered so the page can ask for only the ones it hasn't seen yet.
 */
export class LogBuffer {
  private entries: LogEntryDTO[] = []
  private nextSeq = 1
  readonly capacity: number

  constructor(capacity = 5000) {
    this.capacity = capacity
  }

  /** One serialized pino line. Never throws: a line that can't be read is skipped. */
  write(line: string): void {
    let o: Record<string, unknown>
    try {
      o = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    const data: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(o)) if (!DROP.has(k)) data[k] = v
    this.add({
      level: levelName(Number(o.level)),
      time: typeof o.time === 'number' ? o.time : Date.now(),
      msg: typeof o.msg === 'string' ? o.msg : '',
      mod: typeof o.mod === 'string' ? o.mod : null,
      account: typeof o.account === 'number' ? o.account : null,
      data,
    })
  }

  add(e: Omit<LogEntryDTO, 'seq'>): void {
    this.entries.push({ seq: this.nextSeq++, ...e })
    // Trim in batches so a full buffer doesn't shift the array on every line.
    if (this.entries.length > this.capacity + 500) this.entries.splice(0, this.entries.length - this.capacity)
  }

  /** Lines after `after`, oldest first: the newest `limit` of them. */
  since(after = 0, limit = this.capacity): { entries: LogEntryDTO[]; latest: number } {
    const kept = this.entries.length > this.capacity ? this.entries.slice(this.entries.length - this.capacity) : this.entries
    let lo = 0
    let hi = kept.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (kept[mid]!.seq <= after) lo = mid + 1
      else hi = mid
    }
    const out = kept.slice(Math.max(lo, kept.length - limit))
    return { entries: out, latest: this.nextSeq - 1 }
  }
}

/** The process-wide buffer behind the Logs page. */
export const logBuffer = new LogBuffer()

export interface LoggerOptions {
  /** Level for the console/container output (SAFETYGRAM_LOG_LEVEL). */
  level: string
  /** Level kept for the Logs page (SAFETYGRAM_LOG_PANEL_LEVEL, default debug). */
  panelLevel?: string
  buffer?: LogBuffer
}

/**
 * Logs to stdout at `level`, and into the Logs page buffer at `panelLevel`.
 * The logger itself runs at the more detailed of the two, so code should
 * check the configured level (not `log.level`) to decide how chatty to be.
 */
export function createLogger(opts: LoggerOptions): Logger {
  const level = normalizeLevel(opts.level)
  const panelLevel = normalizeLevel(opts.panelLevel, 'debug')
  const buffer = opts.buffer ?? logBuffer
  const pretty = process.stdout.isTTY && process.env.NODE_ENV !== 'production'
  const out = pretty ? pino.transport({ target: 'pino-pretty', options: { translateTime: 'HH:MM:ss' } }) : pino.destination(1)
  const streams: pino.StreamEntry[] = []
  if (level !== 'silent') streams.push({ level: level as pino.Level, stream: out })
  if (panelLevel !== 'silent') streams.push({ level: panelLevel as pino.Level, stream: { write: (line: string) => buffer.write(line) } })
  const min = LEVEL_NUM[level]! <= LEVEL_NUM[panelLevel]! ? level : panelLevel
  const log = pino({ level: min }, pino.multistream(streams))
  for (const [name, raw] of [
    ['SAFETYGRAM_LOG_LEVEL', opts.level],
    ['SAFETYGRAM_LOG_PANEL_LEVEL', opts.panelLevel],
  ] as const) {
    const cleaned = (raw ?? '').trim().replace(/^['"]|['"]$/g, '').toLowerCase()
    if (cleaned && !LEVELS.includes(cleaned)) log.warn({ value: raw }, `unknown ${name}, using the default`)
  }
  return log
}

/** Logger that discards everything (tests). */
export const silentLogger: Logger = pino({ level: 'silent' })
