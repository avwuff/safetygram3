import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { silentLogger } from '../src/log.ts'
import { floodWaitSeconds, Lane, LaneStoppedError } from '../src/telegram/ratelimit.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { testServices } from './helpers.ts'

const flood = (sec: number) => Object.assign(new Error(`Too Many Requests: retry after ${sec}`), { code: 429 })

describe('floodWaitSeconds', () => {
  it('parses tdlib and raw MTProto forms', () => {
    expect(floodWaitSeconds(flood(239))).toBe(239)
    expect(floodWaitSeconds({ code: 420, message: 'FLOOD_WAIT_239' })).toBe(239)
    expect(floodWaitSeconds({ code: 420, message: 'FLOOD_PREMIUM_WAIT_5' })).toBe(5)
    expect(floodWaitSeconds({ code: 429, message: 'Too Many Requests' })).toBe(30)
    expect(floodWaitSeconds({ code: 400, message: 'PEER_ID_INVALID' })).toBeNull()
    expect(floodWaitSeconds(new Error('boom'))).toBeNull()
  })
})

describe('Lane', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('spaces requests by the minimum gap', async () => {
    const lane = new Lane('t', { concurrency: 1, gapMs: 1000 }, silentLogger)
    const starts: number[] = []
    const t0 = Date.now()
    const all = Promise.all([1, 2, 3].map(() => lane.run(async () => void starts.push(Date.now() - t0))))
    await vi.advanceTimersByTimeAsync(2500)
    await all
    expect(starts).toEqual([0, 1000, 2000])
  })

  it('on FLOOD_WAIT pauses the whole lane, then retries the same call', async () => {
    const lane = new Lane('t', { concurrency: 1, gapMs: 0 }, silentLogger)
    let calls = 0
    const log: string[] = []
    const a = lane.run(async () => {
      calls++
      if (calls === 1) throw flood(239)
      log.push(`a@${Math.round(Date.now() / 1000)}`)
      return 'a'
    })
    const b = lane.run(async () => {
      log.push(`b@${Math.round(Date.now() / 1000)}`)
      return 'b'
    })
    const t0 = Math.round(Date.now() / 1000)
    await vi.advanceTimersByTimeAsync(239_000)
    expect(log).toEqual([]) // nothing runs during the pause
    expect(lane.pausedUntilMs).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await a).toBe('a')
    expect(await b).toBe('b')
    expect(log).toEqual([`a@${t0 + 240}`, `b@${t0 + 240}`]) // retried first, after wait + 1s margin
  })

  it('other errors are passed through without retrying', async () => {
    const lane = new Lane('t', { concurrency: 1, gapMs: 0 }, silentLogger)
    const fn = vi.fn(async () => {
      throw Object.assign(new Error('PEER_ID_INVALID'), { code: 400 })
    })
    await expect(lane.run(fn)).rejects.toThrow('PEER_ID_INVALID')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('runs higher priority first', async () => {
    const lane = new Lane('t', { concurrency: 1, gapMs: 100 }, silentLogger)
    const order: string[] = []
    const ps = [lane.run(async () => void order.push('first')), lane.run(async () => void order.push('low'), { priority: 1 }), lane.run(async () => void order.push('high'), { priority: 9 })]
    await vi.advanceTimersByTimeAsync(500)
    await Promise.all(ps)
    expect(order).toEqual(['first', 'high', 'low'])
  })

  it('stop rejects queued work', async () => {
    const lane = new Lane('t', { concurrency: 1, gapMs: 10_000 }, silentLogger)
    const a = lane.run(async () => 1)
    const b = lane.run(async () => 2)
    lane.stop()
    expect(await a).toBe(1)
    await expect(b).rejects.toBeInstanceOf(LaneStoppedError)
    await expect(lane.run(async () => 3)).rejects.toBeInstanceOf(LaneStoppedError)
  })
})

describe('user refresh sweep', () => {
  it('only picks people not refreshed since staleBefore', async () => {
    const svc = testServices()
    const live = svc.merge.liveSource(1)
    for (const id of [11, 12]) {
      svc.merge.observeUser(1, live, { userId: id, userType: 'regular', firstName: `U${id}` })
      svc.merge.observeChat(1, live, { chatId: id, kind: 'private', peerUserId: id })
      svc.merge.upsertMessage(1, live, { chatId: id, messageId: serverToTdMessageId(1), date: 1, isOutgoing: false, kind: 'text', text: 'x', media: [] })
    }
    svc.db.prepare('UPDATE users SET last_refreshed_at = ? WHERE user_id = 11').run(Date.now())
    const seen: number[] = []
    await svc.watcher.sweep(1, async (u) => void seen.push(u), { staleBefore: Date.now() - 3_600_000, delayMs: 0 })
    expect(seen).toEqual([12])
  })
})

describe('media queue', () => {
  it('profile photos never take more than one download slot', async () => {
    const svc = testServices()
    const live = svc.merge.liveSource(1)
    let inFlightPhotos = 0
    let maxPhotos = 0
    const release: (() => void)[] = []
    svc.media.attach(1, {
      async download(_fileId, priority) {
        if (priority <= 4) {
          inFlightPhotos++
          maxPhotos = Math.max(maxPhotos, inFlightPhotos)
          await new Promise<void>((r) => release.push(r))
          inFlightPhotos--
        }
        return null
      },
      async deleteLocal() {},
    })
    for (let i = 1; i <= 5; i++) {
      svc.merge.observeUser(1, live, { userId: i, userType: 'regular', firstName: `P${i}`, isContact: true, photo: { role: 'main', kind: 'profile_photo', tgUniqueId: `ph${i}`, tgFileId: i } })
      const row = svc.db.prepare('SELECT photo_media_id FROM users WHERE user_id = ?').get(i) as { photo_media_id: number }
      svc.media.handleIdentityPhoto(1, row.photo_media_id, true)
    }
    await new Promise((r) => setImmediate(r))
    expect(maxPhotos).toBe(1)
    while (release.length) {
      release.shift()!()
      await new Promise((r) => setImmediate(r))
    }
    await svc.media.idle()
    expect(maxPhotos).toBe(1)
  })
})
