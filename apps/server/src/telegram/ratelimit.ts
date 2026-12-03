import type { Logger } from '../log.ts'
import { errMessage } from '../util.ts'

/**
 * Telegram flood control for background work.
 *
 * Telegram answers too many requests with FLOOD_WAIT_X (tdlib surfaces it as
 * error 429 "Too Many Requests: retry after X", or 420 FLOOD_WAIT_X). The right
 * response is to stop sending that kind of request for X seconds and then retry.
 *
 * Background calls go through a Lane: a small queue with a concurrency cap and
 * a minimum gap between request starts. When a call hits a flood wait, the
 * whole lane pauses for the requested time (+ jitter) and the call is retried.
 * Interactive calls (sign-in, things the user clicks) don't use lanes.
 */

/** Seconds to wait if `e` is a flood-wait error, else null. */
export function floodWaitSeconds(e: unknown): number | null {
  const err = e as { code?: unknown; message?: unknown }
  const msg = typeof err?.message === 'string' ? err.message : errMessage(e)
  const m = /FLOOD(?:_PREMIUM)?_WAIT_(\d+)/i.exec(msg) ?? /retry after (\d+)/i.exec(msg)
  if (m) return Number(m[1])
  if (err?.code === 429 || err?.code === 420) return 30
  return null
}

export interface LaneOptions {
  /** Max calls in flight. */
  concurrency: number
  /** Minimum ms between call starts. */
  gapMs: number
  /** Random extra 0..jitterMs added to each gap and pause. */
  jitterMs?: number
  /** Give up after this many flood retries of one call (default: effectively never). */
  maxFloodRetries?: number
  /** Warn when one call has been waiting for an answer this long (default 60s; 0 = never). */
  slowCallMs?: number
}

interface Task<T> {
  fn: () => Promise<T>
  priority: number
  resolve: (v: T) => void
  reject: (e: unknown) => void
  floodRetries: number
  label: string
  queuedAt: number
}

export class LaneStoppedError extends Error {
  constructor() {
    super('Telegram session stopped')
  }
}

export class Lane {
  readonly name: string
  private readonly opts: Required<LaneOptions>
  private readonly log: Logger
  private queue: Task<unknown>[] = []
  private active = 0
  private nextStartAt = 0
  private pausedUntil = 0
  private timer: NodeJS.Timeout | null = null
  private stopped = false
  private readonly clock: () => number
  private readonly random: () => number

  constructor(name: string, opts: LaneOptions, log: Logger, deps: { clock?: () => number; random?: () => number } = {}) {
    this.name = name
    this.opts = { jitterMs: 0, maxFloodRetries: 1000, slowCallMs: 60_000, ...opts }
    this.log = log
    this.clock = deps.clock ?? Date.now
    this.random = deps.random ?? Math.random
  }

  /** Queue a call. Higher priority runs first. */
  run<T>(fn: () => Promise<T>, opts: { priority?: number; label?: string } = {}): Promise<T> {
    if (this.stopped) return Promise.reject(new LaneStoppedError())
    return new Promise<T>((resolve, reject) => {
      const task: Task<T> = { fn, priority: opts.priority ?? 0, resolve, reject, floodRetries: 0, label: opts.label ?? this.name, queuedAt: this.clock() }
      this.insert(task as Task<unknown>)
      this.pump()
    })
  }

  get pending(): number {
    return this.queue.length + this.active
  }

  /** Epoch ms until which this lane is paused by a flood wait (0 if not). */
  get pausedUntilMs(): number {
    return this.pausedUntil > this.clock() ? this.pausedUntil : 0
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    for (const t of this.queue.splice(0)) t.reject(new LaneStoppedError())
  }

  private insert(t: Task<unknown>): void {
    // Stable: after existing tasks of the same priority.
    const i = this.queue.findIndex((q) => q.priority < t.priority)
    if (i === -1) this.queue.push(t)
    else this.queue.splice(i, 0, t)
  }

  private jitter(): number {
    return this.opts.jitterMs ? Math.floor(this.random() * this.opts.jitterMs) : 0
  }

  private pump(): void {
    if (this.stopped || this.timer) return
    while (this.active < this.opts.concurrency && this.queue.length) {
      const now = this.clock()
      const readyAt = Math.max(this.nextStartAt, this.pausedUntil)
      if (readyAt > now) {
        this.timer = setTimeout(() => {
          this.timer = null
          this.pump()
        }, readyAt - now)
        this.timer.unref?.()
        return
      }
      const task = this.queue.shift()!
      this.nextStartAt = now + this.opts.gapMs + this.jitter()
      this.active++
      void this.exec(task)
    }
  }

  private async exec(task: Task<unknown>): Promise<void> {
    const startedAt = this.clock()
    const queuedMs = startedAt - task.queuedAt
    if (queuedMs > 30_000) this.log.debug({ lane: this.name, call: task.label, queuedSec: Math.round(queuedMs / 1000) }, `${task.label} started after waiting in the ${this.name} queue`)
    // A call tdlib never answers holds its lane's slot (and everything queued behind it) forever: say so.
    let slow = false
    const watchdog = this.opts.slowCallMs
      ? setInterval(() => {
          slow = true
          this.log.warn(
            { lane: this.name, call: task.label, waitingSec: Math.round((this.clock() - startedAt) / 1000), queued: this.queue.length },
            `no answer from Telegram to ${task.label} yet; other ${this.name} requests are waiting for it`,
          )
        }, this.opts.slowCallMs)
      : null
    watchdog?.unref?.()
    try {
      task.resolve(await task.fn())
      if (slow) this.log.info({ lane: this.name, call: task.label, tookSec: Math.round((this.clock() - startedAt) / 1000) }, `${task.label} answered after a long wait`)
    } catch (e) {
      const wait = floodWaitSeconds(e)
      if (wait !== null && !this.stopped && task.floodRetries < this.opts.maxFloodRetries) {
        task.floodRetries++
        const until = this.clock() + wait * 1000 + 1000 + this.jitter()
        if (until > this.pausedUntil) {
          this.pausedUntil = until
          this.log.warn(
            { lane: this.name, waitSec: wait, queued: this.queue.length + 1, call: task.label },
            `Telegram asked us to slow down: pausing ${this.name} requests for ${wait}s, then retrying`,
          )
        }
        this.queue.unshift(task) // retry first once the pause ends
      } else {
        const err = e as { code?: unknown }
        this.log.debug({ lane: this.name, call: task.label, code: err?.code, err: errMessage(e) }, `${task.label} failed`)
        task.reject(e)
      }
    } finally {
      if (watchdog) clearInterval(watchdog)
      this.active--
      this.pump()
    }
  }
}

/** The lanes one Telegram account uses for background work. */
export interface Lanes {
  /** Message media downloads. */
  media: Lane
  /** Profile and chat photos: slow trickle. */
  photos: Lane
  /** getUser / getUserFullInfo refreshes. */
  users: Lane
  /** getChatHistory / loadChats / getChat for detection and backfill. */
  history: Lane
}

export function createLanes(log: Logger): Lanes {
  return {
    media: new Lane('media', { concurrency: 2, gapMs: 250, jitterMs: 250 }, log),
    photos: new Lane('photos', { concurrency: 1, gapMs: 1500, jitterMs: 1000 }, log),
    users: new Lane('users', { concurrency: 1, gapMs: 2500, jitterMs: 1500 }, log),
    history: new Lane('history', { concurrency: 1, gapMs: 1000, jitterMs: 500 }, log),
  }
}

export function stopLanes(l: Lanes): void {
  for (const lane of Object.values(l)) lane.stop()
}
