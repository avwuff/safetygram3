import { EventEmitter } from 'node:events'
import type { StreamEvent } from '@safetygram/shared'

/** In-process pub/sub feeding the SSE stream. */
export class Bus {
  private ee = new EventEmitter()

  constructor() {
    this.ee.setMaxListeners(100)
  }

  emit(e: StreamEvent): void {
    this.ee.emit('event', e)
  }

  subscribe(fn: (e: StreamEvent) => void): () => void {
    this.ee.on('event', fn)
    return () => this.ee.off('event', fn)
  }
}
