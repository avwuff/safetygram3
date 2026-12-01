// Screenshots of the demo archive for the README, taken in a headless Chromium
// browser (Edge or Chrome; set SAFETYGRAM_BROWSER to its path if not found).
// Builds the web app first if needed. Writes docs/screenshots/<name>.png.
// Usage: node demo/screenshots.ts [name,name...]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEMO_PASSWORD, startDemo } from './start.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(here, '../docs/screenshots')
const only = process.argv[2]?.split(',')

interface Shot {
  name: string
  path: string
  theme: 'memphis' | 'classic'
  dark?: boolean
  height?: number
  /** Script run in the page before the picture. */
  act?: string
}

export const SHOTS: Shot[] = [
  { name: 'overview', path: '/', theme: 'memphis', dark: true },
  { name: 'chat', path: '/chats/1/201', theme: 'memphis', dark: true },
  { name: 'chat-classic', path: '/chats/1/201', theme: 'classic' },
  { name: 'edit-history', path: '/chats/1/201', theme: 'memphis', dark: true, act: `document.querySelector('button[title^="Edited"]').click()` },
  { name: 'group-info', path: '/chats/1/-1001000001/info', theme: 'memphis', dark: true, height: 1250 },
  { name: 'people', path: '/people?tab=private&sort=messages_desc', theme: 'memphis', dark: true },
  { name: 'person', path: '/people/201', theme: 'memphis', dark: true },
  { name: 'deleted', path: '/deleted', theme: 'memphis', dark: true },
  { name: 'alerts', path: '/alerts', theme: 'memphis', dark: true },
  { name: 'search', path: '/search?q=pick', theme: 'memphis', dark: true },
]

function findBrowser(): string {
  const candidates = [
    process.env.SAFETYGRAM_BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ]
  const found = candidates.find((c) => c && fs.existsSync(c))
  if (!found) throw new Error('No Chrome or Edge found: set SAFETYGRAM_BROWSER to the browser executable')
  return found
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

if (!fs.existsSync(path.join(here, '../apps/web/dist/index.html'))) {
  console.log('Building the web app…')
  await new Promise<void>((resolve, reject) =>
    spawn('pnpm', ['build'], { cwd: path.join(here, '..'), stdio: 'inherit', shell: true }).on('exit', (c) => (c ? reject(new Error('build failed')) : resolve())),
  )
}

const demo = await startDemo({ port: 40998, quiet: true })
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'safetygram-shots-'))
const browser = spawn(findBrowser(), ['--headless=new', '--remote-debugging-port=9339', `--user-data-dir=${profile}`, '--hide-scrollbars', 'about:blank'], {
  stdio: 'ignore',
})
try {
  const login = await fetch(`${demo.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: DEMO_PASSWORD }) })
  const [cookieName, cookieValue] = login.headers.getSetCookie()[0]!.split(';')[0]!.split('=') as [string, string]

  let target: { type: string; webSocketDebuggerUrl: string } | undefined
  for (let i = 0; i < 75 && !target; i++) {
    await sleep(200)
    try {
      target = ((await (await fetch('http://127.0.0.1:9339/json')).json()) as (typeof target)[]).find((t) => t?.type === 'page')
    } catch {}
  }
  if (!target) throw new Error('The browser did not start')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((r) => ws.addEventListener('open', r))
  let n = 0
  const pending = new Map<number, (m: { result?: Record<string, any> }) => void>()
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(String(e.data))
    if (m.id && pending.has(m.id)) (pending.get(m.id)!(m), pending.delete(m.id))
  })
  const send = (method: string, params: object = {}) =>
    new Promise<{ result?: Record<string, any> }>((r) => {
      const id = ++n
      pending.set(id, r)
      ws.send(JSON.stringify({ id, method, params }))
    })

  await send('Network.setCookie', { name: cookieName, value: cookieValue, url: demo.url })
  await send('Page.enable')
  fs.mkdirSync(OUT, { recursive: true })
  for (const s of SHOTS) {
    if (only && !only.includes(s.name)) continue
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: s.height ?? 900, deviceScaleFactor: 1, mobile: false })
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: s.dark ? 'dark' : 'light' }] })
    const script = await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.setItem('safetygram.theme', ${JSON.stringify(s.theme)}); localStorage.setItem('sg.account', '1')`,
    })
    await send('Page.navigate', { url: demo.url + s.path })
    await sleep(3000)
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script.result!.identifier })
    if (s.act) {
      await send('Runtime.evaluate', { expression: s.act })
      await sleep(1200)
    }
    const shot = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(OUT, `${s.name}.png`), Buffer.from(shot.result!.data, 'base64'))
    console.log(`docs/screenshots/${s.name}.png`)
  }
  ws.close()
} finally {
  browser.kill()
  await demo.stop()
  await sleep(500)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
}
