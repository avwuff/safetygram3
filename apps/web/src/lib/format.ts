const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const shortDateFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
const yearDateFmt = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

export const fmtTime = (sec: number) => timeFmt.format(sec * 1000)
export const fmtDay = (sec: number) => dayFmt.format(sec * 1000)
export const fmtFull = (ms: number) => fullFmt.format(ms)

/** Compact date for lists: time today, "Mar 4" this year, else with year. */
export function fmtListDate(sec: number | null): string {
  if (!sec) return ''
  const d = new Date(sec * 1000)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return timeFmt.format(d)
  if (d.getFullYear() === now.getFullYear()) return shortDateFmt.format(d)
  return yearDateFmt.format(d)
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
export function fmtAgo(ms: number | null): string {
  if (!ms) return 'never'
  const diff = (ms - Date.now()) / 1000
  const abs = Math.abs(diff)
  if (abs < 60) return rtf.format(Math.round(diff), 'second')
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute')
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour')
  if (abs < 86400 * 30) return rtf.format(Math.round(diff / 86400), 'day')
  if (abs < 86400 * 365) return rtf.format(Math.round(diff / (86400 * 30)), 'month')
  return rtf.format(Math.round(diff / (86400 * 365)), 'year')
}

export function fmtBytes(n: number | null | undefined): string {
  if (!n) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

export const fmtNum = (n: number) => n.toLocaleString()

export function fmtDuration(sec: number | null | undefined): string {
  if (!sec) return ''
  const s = Math.round(sec)
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

export function initials(name: string): string {
  const parts = name.replace(/[^\p{L}\p{N} ]/gu, '').trim().split(/\s+/)
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase()
}

/** Deterministic avatar colour from an id. */
export function avatarColor(id: number): string {
  const palette = ['bg-rose-500', 'bg-orange-500', 'bg-amber-500', 'bg-emerald-500', 'bg-teal-500', 'bg-sky-500', 'bg-indigo-500', 'bg-fuchsia-500']
  return palette[Math.abs(id) % palette.length]!
}

export const KIND_LABEL: Record<string, string> = {
  private: 'Private',
  secret: 'Secret',
  bot: 'Bot',
  basic_group: 'Group',
  supergroup: 'Group',
  channel: 'Channel',
}

export const DELETED_HOW: Record<string, string> = {
  live_event: 'deleted',
  chat_wipe: 'deleted when the chat was wiped',
  chat_wipe_offline: 'chat wiped while offline',
  offline_sweep: 'found deleted later',
  imported: 'deleted (from backup)',
  missing_from_backup: 'missing from a later backup',
  missing_from_history: 'missing from a history download',
  missing_upstream: 'deleted before logging',
}

/** Kinds of messages, as plural labels. */
export const MESSAGE_KIND: Record<string, string> = {
  text: 'Text',
  photo: 'Photos',
  video: 'Videos',
  animation: 'GIFs',
  sticker: 'Stickers',
  voice: 'Voice messages',
  video_note: 'Video messages',
  audio: 'Audio',
  document: 'Files',
  poll: 'Polls',
  location: 'Locations',
  contact: 'Contacts',
  dice: 'Dice',
  call: 'Calls',
  service: 'Service messages',
  rich: 'Rich messages',
  expired_media: 'Expired media',
  other: 'Other',
}
