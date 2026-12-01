/*
 * A call as stored in a message of kind 'call' (its `extra`). Telegram only
 * says that a call happened, who placed it (the message's sender; isOutgoing
 * when that was the account owner), how it ended and how long it lasted.
 */

/** 'private': a one-to-one call. 'group': a group call placed to people (conference call). 'video_chat': a group's or channel's video chat / live stream. */
export type CallScope = 'private' | 'group' | 'video_chat'

/**
 * How the call went, the same whichever side placed it:
 * answered (it was talked: has a duration), missed (never picked up: an
 * outgoing one was cancelled or not answered), declined, busy (the other side
 * was in another call), failed (disconnected before the conversation started),
 * unknown (the source doesn't say).
 */
export type CallOutcome = 'answered' | 'missed' | 'declined' | 'busy' | 'failed' | 'unknown'

/** Why the call ended, as Telegram reported it. */
export type CallReason = 'missed' | 'declined' | 'busy' | 'disconnected' | 'hung_up' | 'upgraded'

/** What a video chat message records. */
export type VideoChatEvent = 'started' | 'ended' | 'scheduled' | 'invited'

export interface CallExtra {
  scope: CallScope
  video: boolean
  outcome: CallOutcome
  /** Seconds; null when unknown or not talked. */
  duration: number | null
  reason?: CallReason | null
  /** Group call: still going on when it was seen. */
  active?: boolean
  /** Group call: some of the other participants (user ids). */
  participantIds?: number[]
  /** Video chats only. */
  event?: VideoChatEvent
  /** Scheduled video chat: when it is to start (unix seconds). */
  scheduledFor?: number | null
  /** Video chat invitation: who was invited (user ids). */
  invitedUserIds?: number[]
}
