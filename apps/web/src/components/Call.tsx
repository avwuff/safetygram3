import type { CallExtra, MessageDTO } from '@safetygram/shared'
import { PhoneIncoming, PhoneMissed, PhoneOff, PhoneOutgoing, Users, Video } from 'lucide-react'
import { fmtFull } from '../lib/format'
import { cx } from './ui'

/* Calls (messages of kind 'call'): who placed it is the sender, how it went is in extra (CallExtra). */

/** Rows saved before calls were described alike only say "a call": treat what's missing as unknown. */
export function callOf(msg: MessageDTO): CallExtra {
  const e = (msg.extra ?? {}) as Partial<CallExtra>
  return { ...e, scope: e.scope ?? 'private', video: e.video === true, outcome: e.outcome ?? 'unknown', duration: e.duration ?? null }
}

/** 42 → "42 s", 185 → "3 min 5 s", 3720 → "1 h 2 min". */
export function fmtCallDuration(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return ''
  const s = Math.round(sec)
  if (s < 60) return `${s} s`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h) return m ? `${h} h ${m} min` : `${h} h`
  return s % 60 ? `${m} min ${s % 60} s` : `${m} min`
}

/** Title and detail as Telegram words them ("Cancelled call", "Missed call", "Outgoing call · 3 min 5 s"). */
export function callText(c: CallExtra, outgoing: boolean): { title: string; detail: string } {
  const what = c.video ? 'video call' : 'call'
  const dir = `${outgoing ? 'Outgoing' : 'Incoming'} ${what}`
  if (c.scope === 'group') {
    const title = `Group ${what}`
    const others = c.participantIds?.length ? ` · with ${c.participantIds.length} other${c.participantIds.length > 1 ? 's' : ''}` : ''
    const state = c.active ? 'Going on' : c.outcome === 'missed' ? (outgoing ? 'Not answered' : 'Missed') : fmtCallDuration(c.duration) || (outgoing ? 'Outgoing' : 'Incoming')
    return { title, detail: state + others }
  }
  switch (c.outcome) {
    case 'answered':
      return { title: dir, detail: fmtCallDuration(c.duration) }
    case 'missed':
      return { title: outgoing ? `Cancelled ${what}` : `Missed ${what}`, detail: outgoing ? 'Not answered' : '' }
    case 'declined':
      return outgoing ? { title: dir, detail: 'Declined' } : { title: `Declined ${what}`, detail: '' }
    case 'busy':
      return outgoing ? { title: dir, detail: 'Line busy' } : { title: `Declined ${what}`, detail: 'Busy' }
    case 'failed':
      return { title: dir, detail: 'Could not connect' }
    default:
      return { title: dir, detail: '' }
  }
}

/** What a video chat message records, after the sender's name. */
export function videoChatText(c: CallExtra): string {
  switch (c.event) {
    case 'ended':
      return `ended the video chat${c.duration ? ` (${fmtCallDuration(c.duration)})` : ''}`
    case 'scheduled':
      return c.scheduledFor ? `scheduled a video chat for ${fmtFull(c.scheduledFor * 1000)}` : 'scheduled a video chat'
    case 'invited': {
      const n = c.invitedUserIds?.length ?? 0
      return n ? `invited ${n} ${n > 1 ? 'people' : 'person'} to the video chat` : 'invited people to the video chat'
    }
    default:
      return 'started a video chat'
  }
}

/** One line for lists and search results. */
export function callSummary(msg: MessageDTO): string {
  const c = callOf(msg)
  if (c.scope === 'video_chat') return `Video chat: ${videoChatText(c)}`
  const t = callText(c, msg.isOutgoing)
  return t.detail ? `${t.title} · ${t.detail}` : t.title
}

/** The call inside its bubble: a round icon (green: talked, red: not), what happened and for how long. */
export function CallView({ msg }: { msg: MessageDTO }) {
  const c = callOf(msg)
  const { title, detail } = callText(c, msg.isOutgoing)
  const failed = c.outcome === 'missed' || c.outcome === 'declined' || c.outcome === 'busy' || c.outcome === 'failed'
  const Icon =
    c.scope === 'group' ? Users : c.video ? Video : c.outcome === 'missed' && !msg.isOutgoing ? PhoneMissed : failed ? PhoneOff : msg.isOutgoing ? PhoneOutgoing : PhoneIncoming
  const tone = c.outcome === 'answered' ? 'm-call-ok bg-emerald-500 text-white' : failed ? 'm-call-fail bg-red-500 text-white' : 'm-call-unknown bg-zinc-400 text-white dark:bg-zinc-600'
  return (
    <div className="m-call flex min-w-44 items-center gap-3 py-0.5" title={c.reason ? `Ended: ${c.reason.replace('_', ' ')}` : undefined}>
      <span className={cx('flex size-9 shrink-0 items-center justify-center rounded-full', tone)}>
        <Icon className="size-[18px]" />
      </span>
      <span className="min-w-0">
        <span className="block font-medium">{title}</span>
        {detail && <span className={cx('block text-xs', failed ? 'text-red-600 dark:text-red-400' : 'opacity-70')}>{detail}</span>}
      </span>
    </div>
  )
}
