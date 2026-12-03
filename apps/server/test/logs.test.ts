import { pino } from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildServer } from '../src/api/server.ts'
import { LogBuffer, levelIncludes } from '../src/log.ts'
import { Lane } from '../src/telegram/ratelimit.ts'
import { AccountManager } from '../src/telegram/manager.ts'
import { testServices } from './helpers.ts'

/** A pino logger writing only into `buf`. */
function bufferLogger(buf: LogBuffer, level = 'debug') {
  return pino({ level }, { write: (line: string) => buf.write(line) })
}

describe('LogBuffer', () => {
  it('keeps lines with their source, account and fields', () => {
    const buf = new LogBuffer(10)
    bufferLogger(buf).child({ mod: 'telegram', account: 2 }).warn({ chatId: 5, err: 'boom' }, 'chat history download failed')
    const { entries, latest } = buf.since()
    expect(latest).toBe(1)
    expect(entries).toEqual([
      { seq: 1, level: 'warn', time: expect.any(Number), msg: 'chat history download failed', mod: 'telegram', account: 2, data: { chatId: 5, err: 'boom' } },
    ])
  })

  it('returns only lines after the given one, and only the newest that fit', () => {
    const buf = new LogBuffer(3)
    const log = bufferLogger(buf)
    for (let i = 1; i <= 1000; i++) log.info({ i }, 'line')
    expect(buf.since(0).entries.map((e) => e.data.i)).toEqual([998, 999, 1000])
    expect(buf.since(999).entries.map((e) => e.data.i)).toEqual([1000])
    expect(buf.since(1000).entries).toEqual([])
    expect(buf.since(0, 1).entries.map((e) => e.data.i)).toEqual([1000])
    expect(buf.since(0).latest).toBe(1000)
  })

  it('skips lines that are not JSON', () => {
    const buf = new LogBuffer()
    buf.write('not json')
    expect(buf.since().entries).toEqual([])
  })
})

describe('levelIncludes', () => {
  it('compares levels', () => {
    expect(levelIncludes('debug', 'info')).toBe(true)
    expect(levelIncludes('info', 'debug')).toBe(false)
    expect(levelIncludes("'DEBUG'", 'debug')).toBe(true)
  })
})

describe('GET /api/logs', () => {
  it('needs a session and returns lines after `after`', async () => {
    const svc = testServices()
    const logs = new LogBuffer()
    const log = bufferLogger(logs)
    log.info('one')
    log.error('two')
    const app = await buildServer({ svc, accounts: new AccountManager(svc), logs })
    expect((await app.inject('/api/logs')).statusCode).toBe(401)
    const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'long enough pw' } })
    const cookie = String(setup.headers['set-cookie']).split(';')[0]!
    const all = (await app.inject({ url: '/api/logs', headers: { cookie } })).json()
    expect(all.entries.map((e: { msg: string }) => e.msg)).toEqual(['one', 'two'])
    expect(all).toMatchObject({ latest: 2, capacity: 5000, level: 'debug' })
    const after = (await app.inject({ url: '/api/logs?after=1', headers: { cookie } })).json()
    expect(after.entries.map((e: { msg: string }) => e.msg)).toEqual(['two'])
    await app.close()
  })
})

describe('Lane slow-call warning', () => {
  afterEach(() => vi.useRealTimers())

  it('warns while a call goes unanswered, and logs when it finally answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const buf = new LogBuffer()
    const lane = new Lane('history', { concurrency: 1, gapMs: 0, slowCallMs: 60_000 }, bufferLogger(buf))
    let answer: (v: string) => void = () => {}
    const p = lane.run(() => new Promise<string>((r) => (answer = r)), { label: 'getChatHistory' })
    void lane.run(async () => 'next', { label: 'getChat' })
    await vi.advanceTimersByTimeAsync(130_000)
    const warns = buf.since().entries.filter((e) => e.level === 'warn')
    expect(warns).toHaveLength(2)
    expect(warns[0]).toMatchObject({ data: { lane: 'history', call: 'getChatHistory', waitingSec: 60, queued: 1 } })
    answer('ok')
    expect(await p).toBe('ok')
    expect(buf.since().entries.slice(-2)).toMatchObject([
      { level: 'info', msg: 'getChatHistory answered after a long wait', data: { tookSec: 130 } },
      { level: 'debug', msg: 'getChat started after waiting in the history queue', data: { queuedSec: 130 } },
    ])
  })

  it('logs a failed call at debug', async () => {
    const buf = new LogBuffer()
    const lane = new Lane('history', { concurrency: 1, gapMs: 0 }, bufferLogger(buf))
    await expect(lane.run(() => Promise.reject(Object.assign(new Error('Chat not found'), { code: 400 })), { label: 'getChat' })).rejects.toThrow()
    expect(buf.since().entries).toMatchObject([{ level: 'debug', msg: 'getChat failed', data: { code: 400, err: 'Chat not found' } }])
  })
})
