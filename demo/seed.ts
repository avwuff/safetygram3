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
import { svgToPng } from './browser.ts'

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
function stored(tgUniqueId: string, f: { sha: Buffer; size: number }) {
  db.prepare("UPDATE media SET state = 'stored', sha256 = ?, ext = 'png', mime = 'image/png', size = ?, stored_at = ?, purge_after = NULL WHERE tg_unique_id = ?").run(
    f.sha,
    f.size,
    Date.now(),
    tgUniqueId,
  )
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
      const pic = picture(lake, 'photo')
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

// ---- alerts
const ev = (at: number, kind: string, chat: number | null, user: number | null, detail: object) =>
  db.prepare('INSERT INTO events (account_id, at, chat_id, user_id, kind, detail_json, alerted_at) VALUES (1, ?, ?, ?, ?, ?, ?)').run(at, chat, user, kind, JSON.stringify(detail), at)
ev((NOW - 30 * D) * 1000, 'chat_wiped', JORDAN, null, { preserved: 14 })
ev((NOW - 20 * D) * 1000, 'account_deleted', null, JORDAN, { username: 'jblake' })
ev((NOW - 90 * D) * 1000, 'name_changed', null, MAYA, { from: 'Maya Chen', to: 'Maya Chen-Lopez' })
ev((base - 1.2 * H) * 1000, 'messages_deleted', MAYA, null, { count: 1, preview: ['Actually, could you pick me up on the way?'] })

// Realistic file sizes for the stats (the drawn files are tiny).
db.prepare("UPDATE media SET size = CASE kind WHEN 'photo' THEN 900000 + (id * 7919) % 1800000 ELSE 40000 + (id * 3571) % 90000 END WHERE state = 'stored'").run()
await new Auth(db, new SettingsStore(db)).setPassword(DEMO_PASSWORD)
// One self-contained file (no -wal/-shm) that stays small in git.
db.pragma('wal_checkpoint(TRUNCATE)')
db.exec('VACUUM')
db.close()
console.log(`Demo archive written to ${dir} (${mid - 1} messages). Web password: ${DEMO_PASSWORD}`)
