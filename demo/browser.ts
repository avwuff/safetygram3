// A local Chrome or Edge, for the demo's screenshots and pictures.
import { spawnSync } from 'node:child_process'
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
