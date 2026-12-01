import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { RETRY_DELAYS_MS, StaleFileRefError, type TdFileOps } from '../src/media/service.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { fakeClock, tempDir, testServices } from './helpers.ts'

function setup() {
  const clock = fakeClock()
  const svc = testServices({ clock })
  const live = svc.merge.liveSource(1)
  svc.merge.observeChat(1, live, { chatId: 10, kind: 'private', peerUserId: 10 })
  /** A photo message whose file has tdlib id `n`; returns its media id. */
  const photo = (n: number) => {
    const r = svc.merge.upsertMessage(1, live, {
      chatId: 10,
      messageId: serverToTdMessageId(n),
      date: n,
      isOutgoing: false,
      kind: 'photo',
      text: null,
      media: [{ role: 'main', kind: 'photo', tgUniqueId: `u${n}`, tgFileId: n, size: 10, mime: 'image/jpeg' }],
    })
    svc.media.handleMessageMedia({ accountId: 1, chatId: 10, chatKind: 'private', messageKind: 'photo' }, r.mediaIds)
    return r.mediaIds[0]!
  }
  const row = (id: number) =>
    svc.db.prepare('SELECT state, attempts, retry_at FROM media WHERE id = ?').get(id) as { state: string; attempts: number; retry_at: number | null }
  return { svc, clock, photo, row }
}

/** Downloads that work: the file holds its tdlib id. */
function workingOps(): TdFileOps {
  const dir = tempDir('sg-td-')
  return {
    async download({ fileId }) {
      const p = path.join(dir, `f${fileId}`)
      fs.writeFileSync(p, `bytes ${fileId}`)
      return { path: p, fileId }
    },
    async deleteLocal() {},
  }
}

const failingOps = (error: () => Error): TdFileOps => ({
  async download() {
    throw error()
  },
  async deleteLocal() {},
})

describe('media downloads: stopping and retrying', () => {
  it('downloads still waiting in the queue when a session stops are queued again when it resumes', async () => {
    const { svc, photo, row } = setup()
    // The first session's downloads hang until it stops (3 run at once; the rest wait in the queue).
    let stop!: () => void
    const stopped = new Promise<void>((r) => (stop = r))
    svc.media.attach(1, {
      async download() {
        await stopped
        throw new Error('Telegram session stopped')
      },
      async deleteLocal() {},
    })
    const ids = [1, 2, 3, 4, 5].map(photo)
    svc.media.detach(1)
    stop()
    await svc.media.idle()
    expect(ids.map((id) => row(id).state)).toEqual(['queued', 'queued', 'queued', 'queued', 'queued'])
    svc.media.attach(1, workingOps())
    await svc.media.idle()
    expect(ids.map((id) => row(id).state)).toEqual(['stored', 'stored', 'stored', 'stored', 'stored'])
  })

  it('a download cut off by a session that is no longer running stays queued, not failed', async () => {
    const { svc, photo, row } = setup()
    svc.media.attach(1, failingOps(() => new Error('Telegram session is not running')))
    const id = photo(1)
    await svc.media.idle()
    expect(row(id)).toEqual({ state: 'queued', attempts: 0, retry_at: null })
  })

  it('tries a failed download again later, further apart each time, then gives up', async () => {
    const { svc, clock, photo, row } = setup()
    svc.media.attach(1, failingOps(() => new Error('network is down')))
    const id = photo(1)
    await svc.media.idle()
    expect(row(id)).toEqual({ state: 'failed', attempts: 1, retry_at: clock() + RETRY_DELAYS_MS[0]! })
    // Not due yet.
    clock.advance(RETRY_DELAYS_MS[0]! - 1)
    expect(svc.media.retryDue()).toBe(0)
    for (let i = 0; i < RETRY_DELAYS_MS.length; i++) {
      clock.advance(RETRY_DELAYS_MS[i]!)
      expect(svc.media.retryDue()).toBe(1)
      await svc.media.idle()
    }
    // Every retry used: no more planned.
    expect(row(id)).toEqual({ state: 'failed', attempts: RETRY_DELAYS_MS.length + 1, retry_at: null })
    clock.advance(RETRY_DELAYS_MS.at(-1)! * 10)
    expect(svc.media.retryDue()).toBe(0)
  })

  it('a retry that works stores the file and clears the count', async () => {
    const { svc, clock, photo, row } = setup()
    svc.media.attach(1, failingOps(() => new Error('timeout')))
    const id = photo(1)
    await svc.media.idle()
    svc.media.detach(1)
    clock.advance(RETRY_DELAYS_MS[0]!)
    // Nothing to download with while the session is stopped: the retry waits for it.
    expect(svc.media.retryDue()).toBe(0)
    svc.media.attach(1, workingOps())
    expect(svc.media.retryDue()).toBe(1)
    await svc.media.idle()
    expect(row(id)).toEqual({ state: 'stored', attempts: 0, retry_at: null })
  })

  it('a file with no current Telegram reference is looked up again later', async () => {
    const { svc, clock, photo, row } = setup()
    let stale = true
    const works = workingOps()
    svc.media.attach(1, {
      download: (ref, p) => (stale ? Promise.reject(new StaleFileRefError(ref.mediaId)) : works.download(ref, p)),
      deleteLocal: async () => {},
    })
    const id = photo(1)
    await svc.media.idle()
    expect(row(id)).toEqual({ state: 'pending', attempts: 1, retry_at: clock() + RETRY_DELAYS_MS[0]! })
    stale = false
    clock.advance(RETRY_DELAYS_MS[0]!)
    expect(svc.media.retryDue()).toBe(1)
    await svc.media.idle()
    expect(row(id).state).toBe('stored')
  })

  it('a file Telegram no longer has is not retried', async () => {
    const { svc, photo, row } = setup()
    svc.media.attach(1, failingOps(() => new Error('File not found')))
    const id = photo(1)
    await svc.media.idle()
    expect(row(id)).toEqual({ state: 'unavailable', attempts: 0, retry_at: null })
  })
})
