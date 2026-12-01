// Runs Safetygram on a throwaway copy of the demo archive (demo/snapshot), so the
// snapshot itself never changes. Telegram stays off.
// Usage: node demo/start.ts [--port 40999] [--keep]
import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEMO_PASSWORD = 'demo-password'
const here = path.dirname(fileURLToPath(import.meta.url))
const SNAPSHOT = path.join(here, 'snapshot')
const MAIN = path.join(here, '../apps/server/src/main.ts')

export interface Demo {
  url: string
  dataDir: string
  stop: () => Promise<void>
}

/** Copy the snapshot to a temporary folder and start the server on it; resolves once it answers. */
export async function startDemo(opts: { port?: number; keep?: boolean; quiet?: boolean } = {}): Promise<Demo> {
  if (!fs.existsSync(path.join(SNAPSHOT, 'safetygram.db'))) throw new Error('No demo snapshot: run `node demo/seed.ts` first')
  const port = opts.port ?? 40999
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safetygram-demo-'))
  fs.cpSync(SNAPSHOT, dataDir, { recursive: true })
  const env = { ...process.env, SAFETYGRAM_DATA_DIR: dataDir, SAFETYGRAM_LISTEN_PORT: String(port), SAFETYGRAM_LISTEN_HOST: '127.0.0.1', TG_API_ID: '', TG_API_HASH: '' }
  const child: ChildProcess = spawn(process.execPath, [MAIN], { env, stdio: opts.quiet ? 'ignore' : 'inherit' })
  const url = `http://127.0.0.1:${port}`
  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r))
      child.kill()
      await exited
    }
    if (!opts.keep) fs.rmSync(dataDir, { recursive: true, force: true })
  }
  for (let i = 0; ; i++) {
    if (child.exitCode !== null) throw new Error(`The demo server exited (code ${child.exitCode})`)
    try {
      await fetch(`${url}/api/session`)
      return { url, dataDir, stop }
    } catch {
      if (i > 150) {
        await stop()
        throw new Error('The demo server did not start')
      }
      await new Promise((r) => setTimeout(r, 200))
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name)
    return i > 0 ? process.argv[i + 1] : undefined
  }
  const demo = await startDemo({ port: arg('--port') ? Number(arg('--port')) : undefined, keep: process.argv.includes('--keep') })
  console.log(`\nSafetygram demo: ${demo.url}  (password: ${DEMO_PASSWORD})\nData: ${demo.dataDir}${process.argv.includes('--keep') ? ' (kept)' : ' (deleted on exit)'}\n`)
  const quit = () => void demo.stop().then(() => process.exit(0))
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
}
