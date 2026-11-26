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

  // Live updates from the server.
  useEffect(() => {
    const onData = (data: string) => {
      const e = JSON.parse(data) as StreamEvent
      switch (e.type) {
        case 'message':
          void qc.invalidateQueries({ queryKey: ['messages', e.accountId, e.chatId] })
          void qc.invalidateQueries({ queryKey: ['chats'] })
          break
        case 'event':
          void qc.invalidateQueries({ queryKey: ['events'] })
          void qc.invalidateQueries({ queryKey: ['stats'] })
          if (e.event.kind === 'chat_wiped' || e.event.kind === 'chat_wiped_offline' || e.event.kind === 'account_deleted' || e.event.kind === 'messages_deleted') {
            void qc.invalidateQueries({ queryKey: ['chats'] })
            void qc.invalidateQueries({ queryKey: ['messages'] })
            void qc.invalidateQueries({ queryKey: ['deleted'] })
            setToasts((t) => [e.event, ...t].slice(0, 4))
          }
          break
        case 'import':
          qc.setQueryData<{ jobs: ImportJobDTO[]; importsDir: string }>(['imports'], (d) =>
            d ? { ...d, jobs: d.jobs.some((j) => j.id === e.job.id) ? d.jobs.map((j) => (j.id === e.job.id ? e.job : j)) : [e.job, ...d.jobs] } : d,
          )
          if (e.job.state !== 'running') {
            void qc.invalidateQueries({ queryKey: ['imports'] })
            void qc.invalidateQueries({ queryKey: ['chats'] })
            void qc.invalidateQueries({ queryKey: ['stats'] })
            void qc.invalidateQueries({ queryKey: ['users'] })
          }
          break
        case 'account':
          qc.setQueryData<AccountDTO[]>(['accounts'], (list) => list?.map((a) => (a.id === e.account.id ? e.account : a)))
          void qc.invalidateQueries({ queryKey: ['accounts'] })
          break
      }
    }
    return subscribeStream(onData)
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
