import { pino, type Logger } from 'pino'

export type { Logger }

const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']

/** Accepts e.g. "debug", "DEBUG", "'debug'"; unknown values fall back to info. */
export function normalizeLevel(raw: string | undefined): string {
  const v = (raw ?? '').trim().replace(/^['"]|['"]$/g, '').toLowerCase()
  return LEVELS.includes(v) ? v : 'info'
}

export function createLogger(rawLevel: string): Logger {
  const level = normalizeLevel(rawLevel)
  const pretty = process.stdout.isTTY && process.env.NODE_ENV !== 'production'
  const log = pino({
    level,
    ...(pretty ? { transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss' } } } : {}),
  })
  const cleaned = (rawLevel ?? '').trim().replace(/^['"]|['"]$/g, '').toLowerCase()
  if (cleaned && !LEVELS.includes(cleaned)) log.warn({ value: rawLevel }, 'unknown SAFETYGRAM_LOG_LEVEL, using info')
  return log
}

/** Logger that discards everything (tests). */
export const silentLogger: Logger = pino({ level: 'silent' })
