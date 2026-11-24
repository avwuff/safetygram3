import { pino, type Logger } from 'pino'

export type { Logger }

export function createLogger(level: string): Logger {
  const pretty = process.stdout.isTTY && process.env.NODE_ENV !== 'production'
  return pino({
    level,
    ...(pretty ? { transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss' } } } : {}),
  })
}

/** Logger that discards everything (tests). */
export const silentLogger: Logger = pino({ level: 'silent' })
