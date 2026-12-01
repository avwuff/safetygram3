import type { AccountDTO, EventDTO, ImportJobDTO, StreamEvent } from '@safetygram/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react'
import { api } from './api'

interface AppState {
  /** null = all accounts */
  accountId: number | null
  setAccountId: (id: number | null) => void
  accounts: AccountDTO[]
  toasts: EventDTO[]
  dismissToast: (id: number) => void
}

const Ctx = createContext<AppState | null>(null)

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [accountId, setAccountIdState] = useState<number | null>(() => {
    const v = localStorage.getItem('sg.account')
    return v ? Number(v) : null
  })
  const [toasts, setToasts] = useState<EventDTO[]>([])
  const qc = useQueryClient()
  const accounts = useQuery({ queryKey: ['accounts'], queryFn: () => api.get<AccountDTO[]>('/api/accounts') })

  const setAccountId = (id: number | null) => {
    setAccountIdState(id)
    if (id === null) localStorage.removeItem('sg.account')
    else localStorage.setItem('sg.account', String(id))
  }

  // Live updates from the server. A busy account sends many a second, and each
  // reload of an open chat fetches several pages, so reloads are throttled:
  // the first runs at once, the rest of a burst become one at its end.
  useEffect(() => {
    const throttle = createThrottle()
    const refresh = (queryKey: unknown[], ms: number) => throttle.run(JSON.stringify(queryKey), ms, () => void qc.invalidateQueries({ queryKey }))
    const onData = (data: string) => {
      const e = JSON.parse(data) as StreamEvent
      switch (e.type) {
        case 'message':
          refresh(['messages', e.accountId, e.chatId], 1000)
          refresh(['chats'], 5000)
          break
        case 'event': {
          const ev = e.event
          refresh(['events'], 2000)
          refresh(['stats'], 5000)
          if (ev.kind === 'chat_wiped' || ev.kind === 'chat_wiped_offline' || ev.kind === 'account_deleted' || ev.kind === 'messages_deleted') {
            refresh(['chats'], 5000)
            // Only the chat it happened in, except a deleted account, which shows in every chat they wrote in.
            refresh(ev.kind !== 'account_deleted' && ev.chatId !== null ? ['messages', ev.accountId, ev.chatId] : ['messages'], 1000)
            refresh(['deleted'], 2000)
            setToasts((t) => [ev, ...t].slice(0, 4))
          }
          break
        }
        case 'import':
          qc.setQueryData<{ jobs: ImportJobDTO[]; importsDir: string }>(['imports'], (d) =>
            d ? { ...d, jobs: d.jobs.some((j) => j.id === e.job.id) ? d.jobs.map((j) => (j.id === e.job.id ? e.job : j)) : [e.job, ...d.jobs] } : d,
          )
          if (e.job.state !== 'running') {
            void qc.invalidateQueries({ queryKey: ['imports'] })
            refresh(['chats'], 5000)
            refresh(['stats'], 5000)
            void qc.invalidateQueries({ queryKey: ['users'] })
          }
          break
        case 'account':
          qc.setQueryData<AccountDTO[]>(['accounts'], (list) => list?.map((a) => (a.id === e.account.id ? e.account : a)))
          refresh(['accounts'], 2000)
          break
      }
    }
    const unsubscribe = subscribeStream(onData)
    return () => {
      unsubscribe()
      throttle.dispose()
    }
  }, [qc])

  const value: AppState = {
    accountId: accountId !== null && accounts.data?.some((a) => a.id === accountId) ? accountId : null,
    setAccountId,
    accounts: accounts.data ?? [],
    toasts,
    dismissToast: (id) => setToasts((t) => t.filter((x) => x.id !== id)),
  }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useAppState(): AppState {
  const v = useContext(Ctx)
  if (!v) throw new Error('useAppState outside provider')
  return v
}

/**
 * Per-key throttle: `run` calls `fn` at once when the key is idle; calls
 * within the next `ms` are folded into one more call at the end of it.
 */
export function createThrottle() {
  const keys = new Map<string, { timer: ReturnType<typeof setTimeout>; pending: (() => void) | null }>()
  return {
    run(key: string, ms: number, fn: () => void): void {
      const busy = keys.get(key)
      if (busy) {
        busy.pending = fn
        return
      }
      fn()
      const entry: { timer: ReturnType<typeof setTimeout>; pending: (() => void) | null } = { timer: setTimeout(tick, ms), pending: null }
      keys.set(key, entry)
      function tick() {
        const next = entry.pending
        if (!next) return void keys.delete(key)
        entry.pending = null
        next()
        entry.timer = setTimeout(tick, ms)
      }
    },
    dispose(): void {
      for (const e of keys.values()) clearTimeout(e.timer)
      keys.clear()
    },
  }
}

/**
 * Receive the server's live updates; returns the unsubscribe. All tabs share
 * one connection through a shared worker (see stream-worker.ts), where the
 * browser has them; otherwise this tab opens its own.
 */
function subscribeStream(onData: (data: string) => void): () => void {
  if (typeof SharedWorker === 'undefined') {
    const es = new EventSource('/api/stream')
    es.onmessage = (m) => onData(m.data as string)
    return () => es.close()
  }
  const port = new SharedWorker(new URL('./stream-worker.ts', import.meta.url), { type: 'module', name: 'safetygram-stream' }).port
  port.onmessage = (m) => onData(m.data as string)
  port.start()
  const close = () => port.postMessage('close')
  // A page kept in the back/forward cache keeps its port: it gets updates again when shown.
  const onHide = (e: PageTransitionEvent) => !e.persisted && close()
  window.addEventListener('pagehide', onHide)
  return () => {
    window.removeEventListener('pagehide', onHide)
    close()
    port.close()
  }
}
