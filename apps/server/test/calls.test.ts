import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type * as Td from 'tdlib-types'
import { describe, expect, it } from 'vitest'
import { callFromExportStatus, callOutcome, callReason } from '../src/ingest/calls.ts'
import { MergeEngine } from '../src/ingest/merge.ts'
import { decodeV1Content } from '../src/import/sgv1.ts'
import { v2Content } from '../src/import/sgv2.ts'
import { parseHtmlPage } from '../src/import/tghtml.ts'
import { convertExportMessage } from '../src/import/tgjson.ts'
import { normalizeContent, normalizeMessage } from '../src/telegram/normalize.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { fakeClock, importSource, testDb } from './helpers.ts'

const MIGRATION = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations', '013_calls.sql')

const tdMessage = (content: unknown, isOutgoing = false): Td.message =>
  ({
    _: 'message',
    id: 5 * 2 ** 20,
    chat_id: 4440001,
    sender_id: { _: 'messageSenderUser', user_id: isOutgoing ? 4440099 : 4440001 },
    is_outgoing: isOutgoing,
    date: 1_700_000_000,
    edit_date: 0,
    media_album_id: '0',
    content,
  }) as unknown as Td.message

const reason = (r: string) => ({ _: `callDiscardReason${r}` })

describe('call outcome', () => {
  it('reads every source spelling of the reason', () => {
    expect(['callDiscardReasonHungUp', 'hangup', 'callDiscardReasonDisconnected', 'disconnect', 'busy', 'callDiscardReasonEmpty', 'whatever'].map(callReason)).toEqual([
      'hung_up',
      'hung_up',
      'disconnected',
      'disconnected',
      'busy',
      null,
      null,
    ])
  })

  it('a duration means it was talked; otherwise the reason decides', () => {
    expect(callOutcome('hung_up', 61)).toBe('answered')
    expect(callOutcome('disconnected', 5)).toBe('answered')
    expect(callOutcome('missed', null)).toBe('missed')
    expect(callOutcome('declined', null)).toBe('declined')
    expect(callOutcome('disconnected', null)).toBe('failed')
    expect(callOutcome('hung_up', null)).toBe('unknown')
  })
})

describe('calls from tdlib', () => {
  it('a talked outgoing video call', () => {
    const r = normalizeMessage(tdMessage({ _: 'messageCall', unique_id: '1', is_video: true, discard_reason: reason('HungUp'), duration: 185 }, true))
    expect(r).toMatchObject({ kind: 'call', text: null, isOutgoing: true, senderUserId: 4440099 })
    expect(r.extra).toEqual({ scope: 'private', video: true, outcome: 'answered', duration: 185, reason: 'hung_up' })
  })

  it('missed, declined and failed calls', () => {
    const extra = (r: string) => normalizeMessage(tdMessage({ _: 'messageCall', unique_id: '0', is_video: false, discard_reason: reason(r), duration: 0 })).extra
    expect(extra('Missed')).toEqual({ scope: 'private', video: false, outcome: 'missed', duration: null, reason: 'missed' })
    expect(extra('Declined')).toMatchObject({ outcome: 'declined' })
    expect(extra('Disconnected')).toMatchObject({ outcome: 'failed' })
    expect(extra('Empty')).toMatchObject({ outcome: 'unknown', reason: null })
  })

  it('group calls', () => {
    const r = normalizeMessage(
      tdMessage({
        _: 'messageGroupCall',
        unique_id: '9',
        is_active: false,
        was_missed: true,
        is_video: false,
        duration: 0,
        other_participant_ids: [
          { _: 'messageSenderUser', user_id: 4440002 },
          { _: 'messageSenderChat', chat_id: -100 },
        ],
      }),
    )
    expect(r.extra).toEqual({ scope: 'group', video: false, outcome: 'missed', duration: null, participantIds: [4440002] })
    const active = normalizeMessage(
      tdMessage({ _: 'messageGroupCall', unique_id: '9', is_active: true, was_missed: false, is_video: true, duration: 0, other_participant_ids: [] }),
    )
    expect(active.extra).toEqual({ scope: 'group', video: true, outcome: 'answered', duration: null, active: true })
  })

  it('video chats', () => {
    const c = (content: unknown) => normalizeContent(-1001, 1, content as Td.MessageContent, null)
    expect(c({ _: 'messageVideoChatStarted', group_call_id: 3 })).toMatchObject({ kind: 'call', text: null, extra: { scope: 'video_chat', event: 'started' } })
    expect(c({ _: 'messageVideoChatEnded', duration: 3720 }).extra).toMatchObject({ scope: 'video_chat', event: 'ended', duration: 3720 })
    expect(c({ _: 'messageVideoChatScheduled', group_call_id: 3, start_date: 1_700_100_000 }).extra).toMatchObject({ event: 'scheduled', scheduledFor: 1_700_100_000 })
    expect(c({ _: 'messageInviteVideoChatParticipants', group_call_id: 3, user_ids: [7, 8] }).extra).toMatchObject({ event: 'invited', invitedUserIds: [7, 8] })
  })
})

describe('calls from backups and exports', () => {
  it('Telegram Desktop JSON export', () => {
    const conv = (m: Record<string, unknown>) =>
      convertExportMessage({ id: 7, type: 'service', date_unixtime: '1609495620', actor: 'Alice', actor_id: 'user1001', text: '', ...m }, 2002, 1001, '/nonexistent')!.rec
    const talked = conv({ action: 'phone_call', duration_seconds: 42, discard_reason: 'hangup' })
    expect(talked).toMatchObject({ kind: 'call', text: null, isOutgoing: true, senderUserId: 1001, versionless: true })
    expect(talked.extra).toEqual({ scope: 'private', video: false, outcome: 'answered', duration: 42, reason: 'hung_up' })
    expect(conv({ action: 'phone_call', discard_reason: 'busy' }).extra).toMatchObject({ outcome: 'busy', duration: null })
    expect(conv({ action: 'phone_call', discard_reason: 'missed' }).extra).toMatchObject({ outcome: 'missed' })
    expect(conv({ action: 'group_call' }).extra).toMatchObject({ scope: 'video_chat', event: 'started' })
    expect(conv({ action: 'group_call', duration: 600 }).extra).toMatchObject({ scope: 'video_chat', event: 'ended', duration: 600 })
    expect(conv({ action: 'invite_to_group_call', members: ['Bob'] })).toMatchObject({ kind: 'call', extra: { scope: 'video_chat', event: 'invited' } })
  })

  it('Telegram Desktop HTML export', () => {
    const call = (id: number, cls: string, status: string) => `
      <div class="message default clearfix" id="message${id}">
        <div class="body">
          <div class="pull_right date details" title="01.01.2021 10:0${id}:00 UTC+00:00">10:0${id}</div>
          <div class="from_name">Alice Tester</div>
          <div class="media_wrap clearfix">
            <div class="media clearfix pull_left ${cls}">
              <div class="fill pull_left"></div>
              <div class="body"><div class="title bold">Bob Builder</div><div class="status details">${status}</div></div>
            </div>
          </div>
        </div>
      </div>`
    const html = `<html><body><div class="history">${call(1, 'media_call success', 'Outgoing call (185 seconds)')}${call(2, 'media_call', 'Missed call')}${call(3, 'media_call', 'Declined call')}</div></body></html>`
    const msgs = parseHtmlPage(html, '/nonexistent').messages
    expect(msgs.map((m) => [m.kind, m.text, m.extra])).toEqual([
      ['call', null, { scope: 'private', video: false, outcome: 'answered', duration: 185, reason: null }],
      ['call', null, { scope: 'private', video: false, outcome: 'missed', duration: null, reason: 'missed' }],
      ['call', null, { scope: 'private', video: false, outcome: 'declined', duration: null, reason: 'declined' }],
    ])
    expect(callFromExportStatus('Cancelled call')).toMatchObject({ outcome: 'missed' })
  })

  it('Safetygram v1 and v2', () => {
    expect(decodeV1Content('ukn', JSON.stringify('messageCall'), () => null)).toEqual({
      kind: 'call',
      text: null,
      media: [],
      extra: { scope: 'private', video: false, outcome: 'unknown', duration: null, reason: null },
    })
    expect(v2Content({ _: 'messageCall', discardReason: { _: 'callDiscardReasonHungUp' }, duration: 30 })).toMatchObject({
      kind: 'call',
      extra: { scope: 'private', video: false, outcome: 'answered', duration: 30, reason: 'hung_up' },
    })
    expect(v2Content({ _: 'messageVoiceChatEnded', duration: 90 })).toMatchObject({ kind: 'call', extra: { scope: 'video_chat', event: 'ended', duration: 90 } })
  })
})

describe('migration 013: calls saved in older shapes', () => {
  it('rewrites each source shape into a call description', () => {
    const db = testDb()
    const m = new MergeEngine(db, fakeClock())
    const src = importSource(db)
    const old: [number, Record<string, unknown> | null][] = [
      [1, { duration: 185, video: true, reason: 'callDiscardReasonHungUp' }],
      [2, { duration: 0, video: false, reason: 'callDiscardReasonMissed' }],
      [3, { duration: 42, reason: 'hangup', action: 'phone_call', author: 'Alice' }],
      [4, { duration: null, reason: 'busy', action: 'phone_call' }],
      [5, { duration: 600, reason: null, action: 'group_call' }],
      [6, { type: 'call' }],
      [7, null],
      [8, { scope: 'private', video: false, outcome: 'declined', duration: null, reason: 'declined' }],
    ]
    for (const [id, extra] of old) {
      m.upsertMessage(1, src, { chatId: 4440001, messageId: serverToTdMessageId(id), date: 1_700_000_000 + id, senderUserId: 4440001, isOutgoing: false, kind: 'call', text: null, extra, media: [] })
    }
    db.exec(fs.readFileSync(MIGRATION, 'utf8'))
    const rows = db.prepare('SELECT extra_json FROM messages ORDER BY date').all() as { extra_json: string | null }[]
    expect(rows.map((r) => JSON.parse(r.extra_json!))).toEqual([
      { scope: 'private', video: true, outcome: 'answered', duration: 185, reason: 'hung_up' },
      { scope: 'private', video: false, outcome: 'missed', duration: null, reason: 'missed' },
      { scope: 'private', video: false, outcome: 'answered', duration: 42, reason: 'hung_up', author: 'Alice' },
      { scope: 'private', video: false, outcome: 'busy', duration: null, reason: 'busy' },
      { scope: 'video_chat', video: false, outcome: 'unknown', duration: 600, event: 'ended' },
      { scope: 'private', video: false, outcome: 'unknown', duration: null, reason: null },
      { scope: 'private', video: false, outcome: 'unknown', duration: null, reason: null },
      { scope: 'private', video: false, outcome: 'declined', duration: null, reason: 'declined' },
    ])
  })
})
