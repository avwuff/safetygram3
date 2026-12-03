import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface Config {
  dataDir: string
  mediaDir: string
  importsDir: string
  dbFile: string
  webDir: string
  listenHost: string
  listenPort: number
  /**
   * Which proxies may set X-Forwarded-For/-Proto (Fastify's `trustProxy`):
   * false (default: the connecting address is the client), true, a hop count,
   * or a comma-separated list of proxy addresses/CIDRs.
   */
  trustProxy: boolean | number | string
  /** Extra host names the web UI may be reached at (besides localhost, IP addresses and the public URL). */
  allowedHosts: string[]
  tgApiId: number | null
  tgApiHash: string | null
  secret: string | null
  logLevel: string
  /** Most detailed level kept in memory for the Logs page (default debug). */
  logPanelLevel: string
  /** Display name reported to Telegram (shows in "Active sessions"). */
  deviceModel: string
  appVersion: string
}

const here = path.dirname(fileURLToPath(import.meta.url))

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = path.resolve(env.SAFETYGRAM_DATA_DIR ?? './data')
  const mediaDir = path.resolve(env.SAFETYGRAM_MEDIA_DIR ?? path.join(dataDir, 'media'))
  const importsDir = path.resolve(env.SAFETYGRAM_IMPORTS_DIR ?? './imports')
  const apiId = env.TG_API_ID ? Number.parseInt(env.TG_API_ID, 10) : NaN
  return {
    dataDir,
    mediaDir,
    importsDir,
    dbFile: path.join(dataDir, 'safetygram.db'),
    webDir: path.resolve(env.SAFETYGRAM_WEB_DIR ?? path.join(here, '../../web/dist')),
    listenHost: env.SAFETYGRAM_LISTEN_HOST ?? '127.0.0.1',
    listenPort: Number.parseInt(env.SAFETYGRAM_LISTEN_PORT ?? '40490', 10),
    trustProxy: parseTrustProxy(env.SAFETYGRAM_TRUST_PROXY),
    allowedHosts: (env.SAFETYGRAM_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    tgApiId: Number.isFinite(apiId) ? apiId : null,
    tgApiHash: env.TG_API_HASH || null,
    secret: env.SAFETYGRAM_SECRET || null,
    logLevel: env.SAFETYGRAM_LOG_LEVEL ?? 'info',
    logPanelLevel: env.SAFETYGRAM_LOG_PANEL_LEVEL ?? 'debug',
    deviceModel: 'Safetygram',
    appVersion: '3.0.0',
  }
}

function parseTrustProxy(v: string | undefined): boolean | number | string {
  const t = v?.trim() ?? ''
  if (t === '' || t === 'false' || t === '0') return false
  if (t === 'true') return true
  if (/^\d+$/.test(t)) return Number(t)
  return t
}
