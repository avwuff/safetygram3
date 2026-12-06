// A local Chrome or Edge, for the demo's screenshots and pictures.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** The browser executable: SAFETYGRAM_BROWSER, or Edge or Chrome where they are usually installed. */
export function findBrowser(): string {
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

/**
 * Draw an SVG as a PNG of `width` x `height` in a headless browser. The app
 * serves SVG files only as downloads, so the demo's pictures are PNGs.
 */
export function svgToPng(svg: string, width: number, height: number): Buffer {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'safetygram-svg-'))
  try {
    const src = path.join(tmp, 'in.svg')
    const out = path.join(tmp, 'out.png')
    fs.writeFileSync(src, svg)
    const r = spawnSync(
      findBrowser(),
      ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${path.join(tmp, 'profile')}`, `--screenshot=${out}`, `--window-size=${width},${height}`, pathToFileURL(src).href],
      { stdio: 'ignore', timeout: 60_000 },
    )
    if (!fs.existsSync(out)) throw new Error(`The browser did not draw the picture (exit ${r.status})`)
    return fs.readFileSync(out)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
  }
}

export interface ClipSpec {
  width: number
  height: number
  seconds: number
  /** The body of `(ctx, t, w, h) => void`, drawing the frame at `t` seconds on a 2D canvas. */
  draw: string
}

/**
 * Record short videos (MP4) of canvas animations in a headless browser, with
 * a PNG of each one's first frame for its thumbnail. The demo has no other way
 * to make video files without ffmpeg.
 */
export async function recordClips(specs: ClipSpec[]): Promise<{ mp4: Buffer; png: Buffer }[]> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'safetygram-clips-'))
  const profile = path.join(tmp, 'profile')
  const proc = spawn(findBrowser(), ['--headless=new', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--autoplay-policy=no-user-gesture-required', 'about:blank'], {
    stdio: 'ignore',
  })
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  try {
    // The browser writes the port it picked to DevToolsActivePort.
    let port: string | undefined
    for (let i = 0; i < 100 && !port; i++) {
      await sleep(100)
      try {
        port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]
      } catch {}
    }
    if (!port) throw new Error('The browser did not start')
    let target: { type: string; webSocketDebuggerUrl: string } | undefined
    for (let i = 0; i < 50 && !target; i++) {
      try {
        target = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as (typeof target)[]).find((t) => t?.type === 'page')
      } catch {}
      if (!target) await sleep(100)
    }
    if (!target) throw new Error('The browser has no page')
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((r) => ws.addEventListener('open', r))
    const result = await new Promise<{ result?: { result?: { value?: string }; exceptionDetails?: unknown } }>((resolve) => {
      ws.addEventListener('message', (e) => {
        const m = JSON.parse(String(e.data))
        if (m.id === 1) resolve(m)
      })
      const expression = `(async () => {
        const MIME = 'video/mp4;codecs=avc1'
        if (!MediaRecorder.isTypeSupported(MIME)) throw new Error('This browser cannot record MP4: use Chrome or Edge 126 or later')
        const specs = ${JSON.stringify(specs.map((s) => ({ ...s, draw: undefined })))}
        const draws = [${specs.map((s) => `(ctx, t, w, h) => { ${s.draw} }`).join(',\n')}]
        const one = (s, draw) => new Promise((done) => {
          const c = document.createElement('canvas')
          c.width = s.width; c.height = s.height
          document.body.append(c)
          const ctx = c.getContext('2d')
          draw(ctx, 0, s.width, s.height)
          const png = c.toDataURL('image/png').split(',')[1]
          const rec = new MediaRecorder(c.captureStream(30), { mimeType: MIME, videoBitsPerSecond: 1_500_000 })
          const parts = []
          rec.ondataavailable = (e) => parts.push(e.data)
          rec.onstop = async () => {
            const buf = new Uint8Array(await new Blob(parts, { type: MIME }).arrayBuffer())
            let bin = ''
            for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000))
            done({ mp4: btoa(bin), png })
          }
          const start = performance.now()
          rec.start()
          const timer = setInterval(() => {
            const t = (performance.now() - start) / 1000
            draw(ctx, Math.min(t, s.seconds), s.width, s.height)
            if (t >= s.seconds) { clearInterval(timer); rec.stop() }
          }, 1000 / 30)
        })
        const out = await Promise.all(specs.map((s, i) => one(s, draws[i])))
        return JSON.stringify(out)
      })()`
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    })
    ws.close()
    const value = result.result?.result?.value
    if (!value) throw new Error(`Recording failed: ${JSON.stringify(result.result?.exceptionDetails ?? result).slice(0, 500)}`)
    return (JSON.parse(value) as { mp4: string; png: string }[]).map((c) => ({ mp4: Buffer.from(c.mp4, 'base64'), png: Buffer.from(c.png, 'base64') }))
  } finally {
    proc.kill()
    await sleep(300)
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
  }
}
