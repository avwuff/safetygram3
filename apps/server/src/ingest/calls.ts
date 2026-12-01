import type { CallExtra, CallOutcome, CallReason, VideoChatEvent } from '@safetygram/shared'

/* Calls from any source, described alike (a message of kind 'call', see CallExtra). */

/** Why a call ended, from any source's spelling: tdlib's callDiscardReasonHungUp, an export's "hangup", ... */
export function callReason(v: unknown): CallReason | null {
  if (typeof v !== 'string') return null
  switch (v.replace(/^callDiscardReason/, '').toLowerCase()) {
    case 'missed':
      return 'missed'
    case 'declined':
      return 'declined'
    case 'busy':
      return 'busy'
    case 'disconnected':
    case 'disconnect':
      return 'disconnected'
    case 'hungup':
    case 'hangup':
    case 'hung_up':
      return 'hung_up'
    case 'upgradetogroupcall':
    case 'upgraded':
      return 'upgraded'
    default:
      return null
  }
}

const seconds = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : null
}

/** A call with a duration was talked; otherwise the reason tells what happened. */
export function callOutcome(reason: CallReason | null, duration: number | null): CallOutcome {
  if (duration && duration > 0) return 'answered'
  switch (reason) {
    case 'missed':
      return 'missed'
    case 'declined':
      return 'declined'
    case 'busy':
      return 'busy'
    case 'disconnected':
      return 'failed'
    default:
      return 'unknown'
  }
}

/** A one-to-one call. */
export function privateCall(o: { video?: unknown; duration?: unknown; reason?: unknown }): CallExtra {
  const reason = callReason(o.reason)
  const duration = seconds(o.duration)
  return { scope: 'private', video: o.video === true, outcome: callOutcome(reason, duration), duration, reason }
}

/** A group call placed to people (not a chat's video chat). */
export function groupCall(o: { video?: unknown; duration?: unknown; missed?: boolean; active?: boolean; participantIds?: number[] }): CallExtra {
  const duration = seconds(o.duration)
  const outcome: CallOutcome = o.missed ? 'missed' : duration || o.active ? 'answered' : 'unknown'
  const out: CallExtra = { scope: 'group', video: o.video === true, outcome, duration }
  if (o.active) out.active = true
  if (o.participantIds?.length) out.participantIds = o.participantIds
  return out
}

/** A group's or channel's video chat (voice chat, live stream) being scheduled, started, ended or joined by invitation. */
export function videoChat(event: VideoChatEvent, o: { duration?: unknown; scheduledFor?: number | null; invitedUserIds?: number[] } = {}): CallExtra {
  const duration = event === 'ended' ? seconds(o.duration) : null
  const out: CallExtra = { scope: 'video_chat', video: false, outcome: 'unknown', duration, event }
  if (event === 'scheduled') out.scheduledFor = o.scheduledFor ?? null
  if (event === 'invited') out.invitedUserIds = o.invitedUserIds ?? []
  return out
}

/**
 * A Telegram Desktop HTML export draws a call as a box whose status says
 * "Outgoing call (42 seconds)", "Missed call", "Cancelled call", "Declined call".
 */
export function callFromExportStatus(status: string | null, video = false): CallExtra {
  const s = (status ?? '').toLowerCase()
  const duration = seconds(/\((\d+)\s*(?:seconds?|sec|s)\b/.exec(s)?.[1])
  const reason: CallReason | null = /missed|cancel/.test(s) ? 'missed' : /declin/.test(s) ? 'declined' : /busy/.test(s) ? 'busy' : null
  return { scope: 'private', video: video || /video/.test(s), outcome: callOutcome(reason, duration), duration, reason }
}
