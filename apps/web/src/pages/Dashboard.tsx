import type { EventDTO, StatsDTO } from '@safetygram/shared'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle } from 'lucide-react'
import { Link } from 'react-router'
import { Badge, Card, Loading, PageHeader } from '../components/ui'
import { api, qs } from '../lib/api'
import { fmtAgo, fmtBytes, fmtNum } from '../lib/format'
import { useAppState } from '../lib/state'

function Stat({ label, value, to }: { label: string; value: string; to?: string }) {
  const inner = (
    <div className="rounded-xl bg-white p-4 ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
      <div className="text-xs font-medium text-zinc-500">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
    </div>
  )
  return to ? (
    <Link to={to} className="block hover:opacity-80">
      {inner}
    </Link>
  ) : (
    inner
  )
}

export function DashboardPage() {
  const { accounts, accountId } = useAppState()
  const stats = useQuery({ queryKey: ['stats'], queryFn: () => api.get<StatsDTO>('/api/stats'), refetchInterval: 60_000 })
  const events = useQuery({
    queryKey: ['events', accountId, 'recent'],
    queryFn: () => api.get<EventDTO[]>(`/api/events${qs({ account: accountId, limit: 8 })}`),
  })
  const attention = accounts.filter((a) => a.auth.step !== 'ready' && a.state !== 'paused' && a.state !== 'logged_out')
  const s = stats.data

  return (
    <>
      <PageHeader title="Overview" />
      {(accounts.length === 0 || attention.length > 0) && (
        <Link
          to="/accounts"
          className="mb-5 flex items-center gap-3 rounded-xl bg-amber-50 p-4 text-sm text-amber-900 ring-1 ring-amber-200 hover:bg-amber-100 dark:bg-amber-500/10 dark:text-amber-200 dark:ring-amber-500/30"
        >
          <AlertTriangle className="size-5 shrink-0" />
          {accounts.length === 0
            ? 'Connect your Telegram account to start logging.'
            : `${attention.map((a) => a.label).join(', ')} ${attention.length === 1 ? 'needs' : 'need'} to sign in to Telegram.`}
        </Link>
      )}
      {!s ? (
        <Loading />
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label="Messages" value={fmtNum(s.messages)} to="/chats" />
          <Stat label="Chats" value={fmtNum(s.chats)} to="/chats" />
          <Stat label="Deleted messages" value={fmtNum(s.deletedMessages)} to="/deleted" />
          <Stat label="Deleted chats" value={fmtNum(s.wipedChats)} to="/alerts" />
          <Stat label="People" value={fmtNum(s.users)} to="/people" />
          <Stat label="Deleted accounts" value={fmtNum(s.deletedAccounts)} to="/people" />
          <Stat label="Media saved" value={`${fmtNum(s.media.stored)} · ${fmtBytes(s.media.storedBytes)}`} />
          <Stat label="Database" value={fmtBytes(s.dbBytes)} />
        </div>
      )}
      <Card title="Recent alerts" actions={<Link to="/alerts" className="text-sm text-brand-600 hover:underline">All alerts</Link>} className="mt-6">
        {events.isPending ? (
          <Loading />
        ) : !events.data?.length ? (
          <p className="text-sm text-zinc-500">Nothing yet. You'll be told here, and by your configured notifications, when a chat or account disappears.</p>
        ) : (
          <ul className="-my-2 divide-y divide-zinc-100 dark:divide-zinc-800">
            {events.data.map((e) => (
              <li key={e.id} className="flex items-center gap-3 py-2 text-sm">
                <Link to={e.link ?? '/alerts'} className="min-w-0 flex-1 truncate hover:underline">
                  {e.title}
                </Link>
                {!e.alertedAt && <Badge>muted</Badge>}
                <span className="shrink-0 text-xs text-zinc-500">{fmtAgo(e.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {s && Object.keys(s.media.byKind).length > 0 && (
        <Card title="Media by type" className="mt-6">
          <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-4">
            {Object.entries(s.media.byKind).map(([k, v]) => (
              <div key={k} className="flex justify-between gap-2">
                <span className="text-zinc-500">{k}</span>
                <span className="tabular-nums">
                  {fmtNum(v.count)} · {fmtBytes(v.bytes)}
                </span>
              </div>
            ))}
          </div>
        </Card>
      )}
    </>
  )
}
