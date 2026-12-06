// Builds the demo archive in demo/snapshot: made-up people, chats, photos, calls,
// edits, deletions and alerts, for screenshots, trying the UI and tests. Every
// name and message is fictional. Dates are relative to when this runs.
// Usage: node demo/seed.ts [outDir]   (default demo/snapshot; replaces it)
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Auth } from '../apps/server/src/api/auth.ts'
import { openDb } from '../apps/server/src/db/db.ts'
import { privateCall } from '../apps/server/src/ingest/calls.ts'
import { MergeEngine } from '../apps/server/src/ingest/merge.ts'
import { MediaStore } from '../apps/server/src/media/store.ts'
import { SettingsStore } from '../apps/server/src/settings.ts'
import { recordClips, svgToPng } from './browser.ts'

/** The demo's web password. */
export const DEMO_PASSWORD = 'demo-password'

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = path.resolve(process.argv[2] ?? path.join(here, 'snapshot'))
fs.rmSync(dir, { recursive: true, force: true })
fs.mkdirSync(dir, { recursive: true })
const db = openDb(path.join(dir, 'safetygram.db'))
const store = new MediaStore(path.join(dir, 'media'))
db.prepare("INSERT INTO accounts (account_id, label, state, tdlib_dir, created_at, tg_user_id) VALUES (1, 'Personal', 'logged_out', '/data/tdlib/1', 0, 100)").run()
const m = new MergeEngine(db)
const live = m.liveSource(1)
const NOW = Math.floor(Date.now() / 1000)
const H = 3600
const D = 86400
let mid = 1
const nextId = () => mid++ * 2 ** 20

// ---- pictures (SVG drawn here, turned into PNG in a headless browser, stored like any file)
const drawn = new Map<string, { sha: Buffer; size: number }>()
function pngFile(svg: string, width: number, height: number): { sha: Buffer; size: number } {
  const known = drawn.get(svg)
  if (known) return known
  const png = svgToPng(svg, width, height)
  const sha = crypto.createHash('sha256').update(png).digest()
  const p = store.pathFor(sha, 'png')
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, png)
  const f = { sha, size: png.length }
  drawn.set(svg, f)
  return f
}
const lake = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="560" viewBox="0 0 800 560">
<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffb37a"/><stop offset=".55" stop-color="#ffd9a8"/><stop offset="1" stop-color="#bfe3f0"/></linearGradient>
<linearGradient id="w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5aa6c8"/><stop offset="1" stop-color="#1f5f86"/></linearGradient></defs>
<rect width="800" height="560" fill="url(#sky)"/><circle cx="560" cy="210" r="56" fill="#fff4d6"/>
<path d="M0 330 L140 170 L240 280 L360 120 L500 300 L620 190 L800 330 Z" fill="#6b7f99"/>
<path d="M0 360 L120 250 L220 330 L330 230 L460 340 L600 260 L800 360 Z" fill="#3f5a4a"/>
<rect y="355" width="800" height="205" fill="url(#w)"/>
<g fill="#fff" opacity=".35"><rect x="520" y="380" width="90" height="4" rx="2"/><rect x="470" y="410" width="160" height="4" rx="2"/><rect x="540" y="445" width="70" height="4" rx="2"/></g>
<path d="M0 470 Q200 430 380 500 T800 480 V560 H0Z" fill="#2c4a3a"/></svg>`
const avatarSvg = (bg: string, fg: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320"><rect width="320" height="320" fill="${bg}"/>
<circle cx="160" cy="128" r="58" fill="${fg}"/><path d="M50 320 C60 220 260 220 270 320Z" fill="${fg}"/></svg>`
const groupSvg = (bg: string, fg: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320"><rect width="320" height="320" fill="${bg}"/>
<path d="M30 250 L120 110 L170 180 L215 120 L290 250Z" fill="${fg}"/><circle cx="235" cy="85" r="26" fill="#fff6c9"/></svg>`

let uniq = 0
function picture(svg: string, kind: string) {
  const [, width, height] = /width="(\d+)" height="(\d+)"/.exec(svg)!.map(Number) as [number, number, number]
  const f = pngFile(svg, width, height)
  const ref = { role: 'main' as const, kind, tgUniqueId: `demo-${++uniq}`, mime: 'image/png', size: f.size, width, height }
  return { ref, f }
}
/** After ingesting: mark the media row with this unique id as stored with its file. */
function stored(tgUniqueId: string, f: { sha: Buffer; size: number }, ext = 'png', mime = 'image/png') {
  db.prepare("UPDATE media SET state = 'stored', sha256 = ?, ext = ?, mime = ?, size = ?, stored_at = ?, purge_after = NULL WHERE tg_unique_id = ?").run(
    f.sha,
    ext,
    mime,
    f.size,
    Date.now(),
    tgUniqueId,
  )
}
function saveFile(bytes: Buffer, ext: string): { sha: Buffer; size: number } {
  const sha = crypto.createHash('sha256').update(bytes).digest()
  const p = store.pathFor(sha, ext)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, bytes)
  return { sha, size: bytes.length }
}

// ---- varied pictures for the Media page: mountains, sea, forest, city and dunes in different light
function rng(seed: number) {
  let a = seed * 2654435761
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const LIGHT = [
  { sky: ['#ffb37a', '#ffd9a8', '#bfe3f0'], sun: '#fff4d6', far: '#6b7f99', near: '#3f5a4a', ground: '#2c4a3a', water: ['#5aa6c8', '#1f5f86'] },
  { sky: ['#5fb4f0', '#a9dcf7', '#e6f6ff'], sun: '#fffbe0', far: '#7d95ad', near: '#4c7a4f', ground: '#3d6b35', water: ['#3d9bd1', '#14588c'] },
  { sky: ['#3b1d5e', '#c2457a', '#ff9a62'], sun: '#ffd27a', far: '#5a3563', near: '#2e1f3d', ground: '#1d1428', water: ['#8a4a7a', '#2d1a3d'] },
  { sky: ['#0b1433', '#1d2a5c', '#3a4a86'], sun: '#f1f3ff', far: '#2a3566', near: '#151c3d', ground: '#0d1229', water: ['#24336b', '#0a1030'] },
  { sky: ['#c9d6df', '#e4ebef', '#f4f6f7'], sun: '#ffffff', far: '#9aa9b5', near: '#6f8290', ground: '#55656f', water: ['#9bb6c4', '#5c7c8c'] },
  { sky: ['#f6a04d', '#fbd28b', '#fdeec9'], sun: '#fff1c2', far: '#b5653a', near: '#8a3f22', ground: '#6b2f1a', water: ['#d48a4a', '#7a3b1e'] },
]
function scene(i: number): string {
  const r = rng(i + 1)
  const L = LIGHT[i % LIGHT.length]!
  const shape = [[800, 560], [800, 600], [600, 800], [800, 800], [800, 500]][i % 5]!
  const [w, h] = shape as [number, number]
  const horizon = Math.round(h * (0.55 + r() * 0.12))
  const sunX = Math.round(w * (0.2 + r() * 0.6))
  const sunY = Math.round(horizon * (0.3 + r() * 0.35))
  const ridge = (base: number, amp: number, n: number) => {
    let d = `M0 ${base}`
    for (let k = 0; k <= n; k++) d += ` L${Math.round((w / n) * k)} ${Math.round(base - r() * amp)}`
    return `${d} L${w} ${h} L0 ${h} Z`
  }
  let land = ''
  switch (Math.floor(i / LIGHT.length + i) % 5) {
    case 0: // mountains and a lake
      land = `<path d="${ridge(horizon, h * 0.35, 6)}" fill="${L.far}"/><path d="${ridge(horizon + 20, h * 0.18, 9)}" fill="${L.near}"/>
<rect y="${horizon + 15}" width="${w}" height="${h}" fill="url(#w)"/><path d="M0 ${h - 60} Q${w * 0.3} ${h - 110} ${w * 0.55} ${h - 50} T${w} ${h - 70} V${h} H0Z" fill="${L.ground}"/>`
      break
    case 1: // open sea
      land = `<rect y="${horizon}" width="${w}" height="${h}" fill="url(#w)"/>${Array.from({ length: 7 }, (_, k) => `<rect x="${Math.round(r() * w * 0.8)}" y="${horizon + 20 + k * 30}" width="${Math.round(60 + r() * 160)}" height="4" rx="2" fill="#fff" opacity=".3"/>`).join('')}
<path d="M${w * 0.2} ${horizon - 6} l50 0 l-8 10 l-34 0z" fill="${L.near}"/>`
      break
    case 2: // forest
      land = `<path d="${ridge(horizon, h * 0.12, 5)}" fill="${L.far}"/>${Array.from({ length: 22 }, () => {
        const x = Math.round(r() * w)
        const t = Math.round(60 + r() * 140)
        const b = Math.round(horizon + 20 + r() * (h - horizon - 40))
        return `<path d="M${x} ${b - t} L${x + t * 0.3} ${b} L${x - t * 0.3} ${b}Z" fill="${L.near}"/>`
      }).join('')}<rect y="${h - 40}" width="${w}" height="40" fill="${L.ground}"/>`
      break
    case 3: // city
      land = Array.from({ length: 14 }, (_, k) => {
        const bw = w / 14
        const bh = Math.round(h * (0.2 + r() * 0.45))
        const x = Math.round(k * bw)
        const lit = Array.from({ length: 6 }, () => `<rect x="${Math.round(x + 6 + r() * (bw - 18))}" y="${Math.round(h - bh + 10 + r() * (bh - 30))}" width="7" height="9" fill="${L.sun}" opacity=".7"/>`).join('')
        return `<rect x="${x}" y="${h - bh}" width="${Math.ceil(bw) - 2}" height="${bh}" fill="${k % 2 ? L.near : L.far}"/>${lit}`
      }).join('')
      break
    default: // dunes
      land = `<path d="M0 ${horizon} Q${w * 0.3} ${horizon - 80} ${w * 0.6} ${horizon} T${w} ${horizon - 20} V${h} H0Z" fill="${L.far}"/>
<path d="M0 ${horizon + 80} Q${w * 0.4} ${horizon + 10} ${w * 0.75} ${horizon + 90} T${w} ${horizon + 60} V${h} H0Z" fill="${L.near}"/>`
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${L.sky[0]}"/><stop offset=".55" stop-color="${L.sky[1]}"/><stop offset="1" stop-color="${L.sky[2]}"/></linearGradient>
<linearGradient id="w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${L.water[0]}"/><stop offset="1" stop-color="${L.water[1]}"/></linearGradient></defs>
<rect width="${w}" height="${h}" fill="url(#sky)"/><circle cx="${sunX}" cy="${sunY}" r="${Math.round(30 + r() * 40)}" fill="${L.sun}"/>${land}</svg>`
}

// ---- videos and GIFs, recorded from canvas animations
const CLIPS = await recordClips([
  {
    // Waves at sunset.
    width: 640, height: 360, seconds: 3,
    draw: `const g = ctx.createLinearGradient(0, 0, 0, h); g.addColorStop(0, '#3b1d5e'); g.addColorStop(.6, '#ff9a62'); ctx.fillStyle = g; ctx.fillRect(0, 0, w, h)
      ctx.fillStyle = '#ffd27a'; ctx.beginPath(); ctx.arc(w * .65, h * .55 + t * 8, 40, 0, 7); ctx.fill()
      ctx.fillStyle = '#2d1a3d'; ctx.fillRect(0, h * .6, w, h)
      for (let k = 0; k < 6; k++) { ctx.strokeStyle = 'rgba(255,200,150,' + (.5 - k * .07) + ')'; ctx.lineWidth = 3; ctx.beginPath()
        for (let x = 0; x <= w; x += 8) ctx.lineTo(x, h * .64 + k * 22 + Math.sin(x / 40 + t * 3 + k) * 5); ctx.stroke() }`,
  },
  {
    // A city street at night, cars passing.
    width: 480, height: 640, seconds: 3,
    draw: `ctx.fillStyle = '#0b1433'; ctx.fillRect(0, 0, w, h)
      for (let k = 0; k < 6; k++) { ctx.fillStyle = k % 2 ? '#1d2a5c' : '#151c3d'; ctx.fillRect(k * 80, 140 + (k * 53) % 120, 76, h) }
      ctx.fillStyle = '#222'; ctx.fillRect(0, h - 160, w, 160)
      for (let k = 0; k < 4; k++) { const x = ((t * 180 + k * 160) % (w + 120)) - 60; ctx.fillStyle = ['#ff6b6b', '#ffd93d', '#6bcBff', '#c3f'][k]; ctx.fillRect(x, h - 120 + (k % 2) * 50, 70, 26); ctx.fillStyle = '#fff6c9'; ctx.fillRect(x + 64, h - 114 + (k % 2) * 50, 6, 6) }`,
  },
  {
    // Rain on a window.
    width: 640, height: 360, seconds: 3,
    draw: `ctx.fillStyle = '#55656f'; ctx.fillRect(0, 0, w, h); ctx.fillStyle = '#9aa9b5'; ctx.fillRect(0, h * .55, w, h)
      ctx.strokeStyle = 'rgba(230,240,255,.6)'; ctx.lineWidth = 2
      for (let k = 0; k < 60; k++) { const x = (k * 97) % w; const y = ((k * 53) + t * 400) % (h + 40) - 20; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - 4, y + 18); ctx.stroke() }`,
  },
  {
    // GIF: a bouncing ball.
    width: 320, height: 320, seconds: 2,
    draw: `ctx.fillStyle = '#fde68a'; ctx.fillRect(0, 0, w, h); const p = Math.abs(Math.sin(t * Math.PI * 1.5))
      ctx.fillStyle = 'rgba(0,0,0,.15)'; ctx.beginPath(); ctx.ellipse(w / 2, h - 40, 50 - p * 20, 10, 0, 0, 7); ctx.fill()
      ctx.fillStyle = '#db2777'; ctx.beginPath(); ctx.arc(w / 2, h - 90 - p * 150, 45, 0, 7); ctx.fill()`,
  },
  {
    // GIF: confetti.
    width: 400, height: 300, seconds: 2,
    draw: `ctx.fillStyle = '#1a1430'; ctx.fillRect(0, 0, w, h); ctx.font = 'bold 44px sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = '#fff'; ctx.fillText('Yay!', w / 2, h / 2 + 15)
      const cs = ['#ff4f9a', '#ffd23f', '#3ddc97', '#5f7dff', '#ff7a45']
      for (let k = 0; k < 40; k++) { ctx.fillStyle = cs[k % 5]; ctx.save(); ctx.translate((k * 71) % w, ((k * 37) + t * 160) % h); ctx.rotate(t * 4 + k); ctx.fillRect(-5, -3, 10, 6); ctx.restore() }`,
  },
  {
    // GIF: a spinning flower.
    width: 300, height: 300, seconds: 2,
    draw: `ctx.fillStyle = '#bbf7d0'; ctx.fillRect(0, 0, w, h); ctx.save(); ctx.translate(w / 2, h / 2); ctx.rotate(t * Math.PI)
      for (let k = 0; k < 8; k++) { ctx.rotate(Math.PI / 4); ctx.fillStyle = k % 2 ? '#7c3aed' : '#a78bfa'; ctx.beginPath(); ctx.ellipse(0, -60, 26, 50, 0, 0, 7); ctx.fill() }
      ctx.fillStyle = '#facc15'; ctx.beginPath(); ctx.arc(0, 0, 30, 0, 7); ctx.fill(); ctx.restore()`,
  },
])
/** A video or GIF message's files: the clip and its first frame as the thumbnail. */
function clip(n: number, kind: 'video' | 'animation', seconds: number) {
  const c = CLIPS[n]!
  const meta = /* the spec */ [[640, 360], [480, 640], [640, 360], [320, 320], [400, 300], [300, 300]][n]!
  const main = { role: 'main' as const, kind, tgUniqueId: `demo-${++uniq}`, mime: 'video/mp4', size: c.mp4.length, width: meta[0], height: meta[1], duration: seconds }
  const thumb = { role: 'thumbnail' as const, kind: 'thumbnail', tgUniqueId: `demo-${++uniq}`, mime: 'image/png', size: c.png.length }
  return {
    refs: [main, thumb],
    save() {
      stored(main.tgUniqueId, saveFile(c.mp4, 'mp4'), 'mp4', 'video/mp4')
      stored(thumb.tgUniqueId, saveFile(c.png, 'png'))
    },
  }
}

// ---- people
const ME = 100
m.observeUser(1, live, { userId: ME, userType: 'regular', firstName: 'Sam', lastName: 'Rivera', username: 'samrivera' })
const people: [number, string, string, string?][] = [
  [201, 'Maya', 'Chen', 'mayachen'],
  [202, 'Leo', 'Park', 'leopark'],
  [203, 'Priya', 'Shah', 'priya.s'],
  [204, 'Tom', 'Becker'],
  [205, 'Nora', 'Ali', 'nora_ali'],
  [206, 'Ethan', 'Brooks', 'ebrooks'],
  [207, 'Grace', 'Kim'],
  [208, 'Omar', 'Haddad', 'omarh'],
  [209, 'Lucia', 'Romero', 'lucia.r'],
  [210, 'Ben', 'Carter'],
  [211, 'Ava', 'Novak', 'avanovak'],
  [212, 'Felix', 'Wagner'],
  [213, 'Isla', 'Murphy', 'islam'],
  [214, 'Ravi', 'Kumar', 'ravik'],
]
const colors = [['#fde68a', '#d97706'], ['#bfdbfe', '#2563eb'], ['#fbcfe8', '#db2777'], ['#bbf7d0', '#16a34a'], ['#ddd6fe', '#7c3aed']]
const t0 = (NOW - 400 * D) * 1000
people.forEach(([id, first, last, username], i) => {
  const pic = i < 5 ? picture(avatarSvg(colors[i]![0]!, colors[i]![1]!), 'profile_photo') : null
  m.observeUser(1, live, { userId: id, userType: 'regular', firstName: first, lastName: last, username, photo: pic?.ref }, t0)
  if (pic) stored(pic.ref.tgUniqueId, pic.f)
  m.observeChat(1, live, { chatId: id, kind: 'private', peerUserId: id }, t0)
})
// Maya changed her name and photo once.
m.observeUser(1, live, { userId: 201, userType: 'regular', firstName: 'Maya', lastName: 'Chen-Lopez', username: 'mayachen' }, (NOW - 90 * D) * 1000)
// A deleted account, whose name Safetygram kept.
const JORDAN = 220
m.observeUser(1, live, { userId: JORDAN, userType: 'regular', firstName: 'Jordan', lastName: 'Blake', username: 'jblake', phone: '15550123' }, t0)
m.observeChat(1, live, { chatId: JORDAN, kind: 'private', peerUserId: JORDAN }, t0)

const say = (chatId: number, from: number | null, date: number, text: string | null, extra: Record<string, unknown> = {}) =>
  m.upsertMessage(1, live, { chatId, messageId: nextId(), date, senderUserId: from, isOutgoing: from === ME, kind: 'text', text, media: [], ...extra })

// ---- small talk in the other private chats
const lines = ['Did you see the game last night?', 'Sending the file now', 'Thanks so much!', 'Running 5 min late', 'Lunch tomorrow?', 'Haha yes 😂', 'Can you call me later?', 'Happy birthday! 🎉', 'Got it, thanks', 'See you there']
people.slice(1).forEach(([id], i) => {
  const n = 6 + ((i * 7) % 15)
  for (let k = 0; k < n; k++) say(id, k % 2 ? ME : id, NOW - (i + 1) * 5 * H - (n - k) * 2 * H - i * 3 * D, lines[(i + k) % lines.length]!)
})
// Jordan: messages, then the account and the chat were deleted.
for (let k = 0; k < 14; k++) say(JORDAN, k % 2 ? ME : JORDAN, NOW - 40 * D + k * 3 * H, lines[k % lines.length]!)
m.markChatWiped(1, JORDAN, 'live_event', (NOW - 30 * D) * 1000)
m.observeUser(1, live, { userId: JORDAN, userType: 'deleted' }, (NOW - 20 * D) * 1000)
db.prepare('UPDATE chats SET wiped_at = ? WHERE account_id = 1 AND chat_id = ?').run((NOW - 30 * D) * 1000, JORDAN)

// ---- the featured chat with Maya (newest, so it's at the top)
const MAYA = 201
const base = NOW - 3 * H
say(MAYA, MAYA, base - 26 * H, 'Hey! Are we still on for Saturday?')
say(MAYA, ME, base - 25.9 * H, 'Yes! Trailhead at 8?')
say(MAYA, MAYA, base - 25.8 * H, 'Perfect 👍')
const photoPic = picture(lake, 'photo')
m.upsertMessage(1, live, { chatId: MAYA, messageId: nextId(), date: base - 2 * H, senderUserId: MAYA, isOutgoing: false, kind: 'photo', text: 'Found this spot last week 😍', media: [photoPic.ref] })
stored(photoPic.ref.tgUniqueId, photoPic.f)
say(MAYA, ME, base - 1.95 * H, "Wow, that's beautiful. Let's go there!")
const snack = { chatId: MAYA, messageId: nextId(), date: base - 1.9 * H, senderUserId: MAYA, isOutgoing: false, kind: 'text', text: "I'll bring sandwiches", media: [] }
m.upsertMessage(1, live, snack)
m.applyEdit(1, live, { ...snack, text: "I'll bring snacks and coffee ☕" })
const gone = { chatId: MAYA, messageId: nextId(), date: base - 1.5 * H, senderUserId: MAYA, isOutgoing: false, kind: 'text', text: 'Actually, could you pick me up on the way?', media: [] }
m.upsertMessage(1, live, gone)
m.markDeleted(1, MAYA, [gone.messageId], 'live_event', (base - 1.2 * H) * 1000)
m.upsertMessage(1, live, { chatId: MAYA, messageId: nextId(), date: base - H, senderUserId: ME, isOutgoing: true, kind: 'call', text: null, media: [], extra: privateCall({ duration: 263, reason: 'hungUp' }) })
say(MAYA, ME, base - 0.9 * H, 'Sure, see you at 7:30 then')
m.upsertMessage(1, live, { chatId: MAYA, messageId: nextId(), date: base - 0.2 * H, senderUserId: MAYA, isOutgoing: false, kind: 'call', text: null, media: [], extra: privateCall({ video: true, reason: 'missed' }) })
say(MAYA, MAYA, base, 'Sorry, wrong button 🙈 See you Saturday!')

// ---- a group with history
const G = -1001000001
const members = [ME, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211]
const g1 = picture(groupSvg('#a7f3d0', '#047857'), 'chat_photo')
m.observeChat(1, live, { chatId: G, kind: 'supergroup', title: 'Hiking crew', photo: g1.ref }, (NOW - 700 * D) * 1000)
stored(g1.ref.tgUniqueId, g1.f)
m.observeChat(1, live, { chatId: G, kind: 'supergroup', title: 'Weekend Hikers', photo: g1.ref }, (NOW - 300 * D) * 1000)
const g2 = picture(groupSvg('#fde68a', '#b45309'), 'chat_photo')
m.observeChat(1, live, { chatId: G, kind: 'supergroup', title: 'Weekend Hikers ⛰️', photo: g2.ref }, (NOW - 60 * D) * 1000)
stored(g2.ref.tgUniqueId, g2.f)
const hike = ['Who is in for Sunday?', "I'm in!", 'Weather looks good ☀️', 'Meeting at the north lot', 'Bring water, it gets hot', 'Great hike today everyone', 'Photos coming soon', 'Next time: the ridge trail?', 'Count me in', 'Carpool from downtown?']
for (let d = 700; d > 0; d -= 3) {
  for (let k = 0; k < 1 + (d % 3); k++) {
    const from = members[(d + k * 5) % members.length]!
    const date = NOW - d * D - k * 900 - 5 * H
    if ((d + k) % 11 === 0) {
      // A trail photo now and then.
      const pic = picture(scene(d), 'photo')
      m.upsertMessage(1, live, { chatId: G, messageId: nextId(), date, senderUserId: from, isOutgoing: from === ME, kind: 'photo', text: 'From the trail', media: [pic.ref] })
      stored(pic.ref.tgUniqueId, pic.f)
    } else if ((d + k) % 17 === 0) {
      const r = { chatId: G, messageId: nextId(), date, senderUserId: from, isOutgoing: from === ME, kind: 'text', text: 'Meet at 9', media: [] }
      m.upsertMessage(1, live, r)
      m.applyEdit(1, live, { ...r, text: 'Meet at 9:30 instead' })
    } else say(G, from, date, hike[(d + k) % hike.length]!)
  }
}
say(G, 203, NOW - 300 * D, 'changed the title to "Weekend Hikers"', { kind: 'service', extra: { type: 'messageChatChangeTitle' } })
say(G, 205, NOW - 60 * D, 'changed the title to "Weekend Hikers ⛰️"', { kind: 'service', extra: { type: 'messageChatChangeTitle' } })
for (let i = 0; i < 30; i++) m.markDeleted(1, G, [(40 + i * 23) * 2 ** 20], 'live_event', (NOW - i * 9 * D - (i % 5) * 3 * H) * 1000)

// ---- more chats for the list
const other: [number, string, 'supergroup' | 'channel' | 'basic_group'][] = [
  [-1001000002, 'Book Club 📚', 'supergroup'],
  [-1001000003, 'Family', 'basic_group'],
  [-1001000004, 'Tech News Daily', 'channel'],
  [-1001000005, 'Neighbourhood Watch', 'supergroup'],
]
other.forEach(([id, title, kind], i) => {
  m.observeChat(1, live, { chatId: id, kind, title }, t0)
  for (let k = 0; k < 20 + i * 15; k++) {
    const from = kind === 'channel' ? null : members[(k + i) % members.length]!
    say(id, from, NOW - (i + 1) * 9 * H - k * 7 * H, lines[(k + i) % lines.length]!)
  }
})

// ---- photos, videos and GIFs across the private chats and the family group, for the Media page
{
  const FAMILY = -1001000003
  // Each chat's newest message, so the new ones don't change the order of the chat list.
  const newest = new Map(
    (db.prepare('SELECT chat_id, max(date) AS d FROM messages WHERE account_id = 1 GROUP BY chat_id').all() as { chat_id: number; d: number }[]).map((r) => [r.chat_id, r.d]),
  )
  const chats = [...people.slice(1, 9).map(([id]) => id), FAMILY]
  const captions = ['Look at this!', null, 'From this weekend', null, 'Wish you were here', null, null, 'The view this morning', null, 'Haha 😂']
  let pi = 100
  for (let n = 0; n < 34; n++) {
    const date = NOW - 4 * H - n * 19 * H - (n % 3) * 2 * H
    const chatId = chats.filter((c) => (newest.get(c) ?? 0) > date + 600)[n % 7] ?? FAMILY
    const from = n % 4 === 1 ? ME : chatId === FAMILY ? members[(n * 3) % members.length]! : chatId
    const base = { chatId, messageId: nextId(), date, senderUserId: from, isOutgoing: from === ME, text: captions[n % captions.length]! }
    if (n % 6 === 2) {
      const c = clip(Math.floor(n / 6) % 3, 'video', 3)
      m.upsertMessage(1, live, { ...base, kind: 'video', media: c.refs })
      c.save()
    } else if (n % 6 === 5) {
      const c = clip(3 + (Math.floor(n / 6) % 3), 'animation', 2)
      m.upsertMessage(1, live, { ...base, kind: 'animation', text: null, media: c.refs })
      c.save()
    } else {
      // A day out: a few photos a minute apart.
      for (let k = 0; k < [4, 2, 0, 6, 3, 0][n % 6]!; k++) {
        const pic = picture(scene(pi++), 'photo')
        m.upsertMessage(1, live, { ...base, messageId: k ? nextId() : base.messageId, date: date - k * 60, text: k ? null : base.text, kind: 'photo', media: [pic.ref] })
        stored(pic.ref.tgUniqueId, pic.f)
      }
    }
  }
}

// ---- alerts
const ev = (at: number, kind: string, chat: number | null, user: number | null, detail: object) =>
  db.prepare('INSERT INTO events (account_id, at, chat_id, user_id, kind, detail_json, alerted_at) VALUES (1, ?, ?, ?, ?, ?, ?)').run(at, chat, user, kind, JSON.stringify(detail), at)
ev((NOW - 30 * D) * 1000, 'chat_wiped', JORDAN, null, { preserved: 14 })
ev((NOW - 20 * D) * 1000, 'account_deleted', null, JORDAN, { username: 'jblake' })
ev((NOW - 90 * D) * 1000, 'name_changed', null, MAYA, { from: 'Maya Chen', to: 'Maya Chen-Lopez' })
ev((base - 1.2 * H) * 1000, 'messages_deleted', MAYA, null, { count: 1, preview: ['Actually, could you pick me up on the way?'] })

// Realistic file sizes for the stats (the drawn files are tiny).
db.prepare("UPDATE media SET size = CASE kind WHEN 'photo' THEN 900000 + (id * 7919) % 1800000 WHEN 'video' THEN 4000000 + (id * 7919) % 20000000 WHEN 'animation' THEN 300000 + (id * 3571) % 1500000 ELSE 40000 + (id * 3571) % 90000 END WHERE state = 'stored'").run()
await new Auth(db, new SettingsStore(db)).setPassword(DEMO_PASSWORD)
// One self-contained file (no -wal/-shm) that stays small in git.
db.pragma('wal_checkpoint(TRUNCATE)')
db.exec('VACUUM')
db.close()
console.log(`Demo archive written to ${dir} (${mid - 1} messages). Web password: ${DEMO_PASSWORD}`)
