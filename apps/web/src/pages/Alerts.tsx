import type { EventDTO } from '@safetygram/shared'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Bell, BellOff, Check } from 'lucide-react'
import { Link } from 'react-router'
import { Badge, Button, cx, Empty, Loading, PageHeader, Select } from '../components/ui'
import { api, qs } from '../lib/api'
import { fmtAgo, fmtFull } from '../lib/format'
import { useAppState } from '../lib/state'
import { useState } from 'react'

const KIND_LABELS: Record<string, string> = {
  chat_wiped: 'Chat deleted',
  chat_wiped_offline: 'Chat deleted (offline)',
  messages_deleted: 'Messages deleted',
  account_deleted: 'Account deleted',
  possible_reregistration: 'Possible new account',
  name_changed: 'Name changed',
  username_changed: 'Username changed',
  login: 'Sign-in',
  login_failed: 'Failed sign-in',
}
const KIND_TONE: Record<string, 'red' | 'violet' | 'amber' | 'zinc' | 'blue'> = {
  chat_wiped: 'red',
  chat_wiped_offline: 'red',
  messages_deleted: 'amber',
  account_deleted: 'violet',
  possible_reregistration: 'violet',
  name_changed: 'blue',
  username_changed: 'blue',
  login: 'zinc',
  login_failed: 'red',
}

function detailLine(e: EventDTO): string | null {
  const d = e.detail
  switch (e.kind) {
    case 'chat_wiped':
    case 'chat_wiped_offline':
      return d.preserved !== undefined ? `${d.preserved} messages preserved` : null
    case 'messages_deleted':
      return Array.isArray(d.preview) && d.preview.length ? `“${String(d.preview[0]).slice(0, 140)}”${d.count && Number(d.count) > 1 ? ` and ${Number(d.count) - 1} more` : ''}` : null
    case 'account_deleted':
      return [d.username && `@${d.username}`, d.phone && `+${d.phone}`, d.messages !== undefined && `${d.messages} messages logged`, d.lastActiveAt && `last active ${fmtAgo(Number(d.lastActiveAt))}`]
        .filter(Boolean)
        .join(' · ')
    case 'name_changed':
    case 'username_changed':
      return d.from !== undefined ? `${String(d.from || '—')} → ${String(d.to || '—')}` : null
    case 'possible_reregistration':
      return d.previousName ? `Same phone number as ${d.previousName}, who deleted their account` : null
    case 'login':
    case 'login_failed':
      return d.ip ? `from ${d.ip}` : null
    default:
      return null
  }
}

export function AlertsPage() {
  const { accountId } = useAppState()
  const qc = useQueryClient()
  const [kind, setKind] = useState('')
  const res = useInfiniteQuery({
    queryKey: ['events', accountId, kind],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => api.get<EventDTO[]>(`/api/events${qs({ account: accountId, kind, before: pageParam, limit: 50 })}`),
    getNextPageParam: (last) => (last.length === 50 ? last[last.length - 1]!.id : undefined),
  })
  const dismiss = useMutation({
    mutationFn: (id: number) => api.post(`/api/events/${id}/dismiss`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['events'] }),
  })
  const events = res.data?.pages.flat() ?? []

  return (
    <>
      <PageHeader
        title="Alerts"
        subtitle="Everything Safetygram noticed. Muted items were recorded without sending a notification."
        actions={
          <Select value={kind} onChange={(e) => setKind(e.target.value)} className="w-auto">
            <option value="">All events</option>
            {Object.entries(KIND_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
        }
      />
      <div className="rounded-xl bg-white ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
        {res.isPending ? (
          <Loading />
        ) : events.length === 0 ? (
          <Empty icon={<Bell className="size-8" />} title="No alerts yet" />
        ) : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {events.map((e) => {
              const line = detailLine(e)
              const body = (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={KIND_TONE[e.kind]}>{KIND_LABELS[e.kind] ?? e.kind}</Badge>
                    <span className="font-medium">{e.title}</span>
                  </div>
                  {line && <div className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">{line}</div>}
                  <div className="mt-1 flex items-center gap-2 text-xs text-zinc-500">
                    <span title={fmtFull(e.at)}>{fmtAgo(e.at)}</span>
                    {e.alertedAt ? (
                      <span className="inline-flex items-center gap-0.5">
                        <Bell className="size-3" /> notified
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-0.5">
                        <BellOff className="size-3" /> muted
                      </span>
                    )}
                  </div>
                </>
              )
              return (
                <li key={e.id} className={cx('flex items-start gap-3 px-4 py-3', e.dismissedAt && 'opacity-50')}>
                  {e.link ? (
                    <Link to={e.link} className="min-w-0 flex-1 hover:opacity-80">
                      {body}
                    </Link>
                  ) : (
                    <div className="min-w-0 flex-1">{body}</div>
                  )}
                  {!e.dismissedAt && (
                    <Button size="sm" variant="ghost" onClick={() => dismiss.mutate(e.id)} title="Mark as seen">
                      <Check className="size-4" />
                    </Button>
                  )}
                </li>
              )
            })}
            {res.hasNextPage && (
              <li className="flex justify-center p-3">
                <Button busy={res.isFetchingNextPage} onClick={() => void res.fetchNextPage()}>
                  Load more
                </Button>
              </li>
            )}
          </ul>
        )}
      </div>
    </>
  )
}
