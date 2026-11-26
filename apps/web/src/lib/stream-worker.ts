/**
 * One live-update connection (/api/stream) shared by every open tab.
 *
 * Over plain http, browsers allow only about six connections to a server, for
 * all its tabs together. Each tab holding its own stream open used them up,
 * and from the seventh tab or so on nothing loaded any more. Tabs connect to
 * this shared worker instead, which keeps the one stream and passes each
 * message to all of them.
 */

interface Port {
  postMessage(data: unknown): void
  start(): void
  onmessage: ((e: MessageEvent) => void) | null
}

const ports = new Set<Port>()
let es: EventSource | null = null
let retry: ReturnType<typeof setTimeout> | null = null

function open(): void {
  if (retry) clearTimeout(retry)
  retry = null
  es?.close()
  es = new EventSource('/api/stream')
  es.onmessage = (msg) => {
    for (const p of ports) p.postMessage(msg.data)
  }
  es.onerror = () => {
    // EventSource retries a dropped stream by itself, but gives up on an error
    // response (e.g. before signing in): try again a little later.
    if (es?.readyState === EventSource.CLOSED && !retry) retry = setTimeout(open, 5000)
  }
}

;(self as unknown as { onconnect: (e: MessageEvent) => void }).onconnect = (e) => {
  const port = e.ports[0] as unknown as Port
  ports.add(port)
  // Tabs say when they close (ports give no sign of it themselves).
  port.onmessage = (m) => {
    if (m.data === 'close') ports.delete(port)
  }
  port.start()
  // A tab that has just opened (or signed in) gets a working stream right away.
  if (!es || es.readyState === EventSource.CLOSED) open()
}
