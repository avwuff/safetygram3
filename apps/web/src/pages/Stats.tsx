import type { StatsOverviewDTO } from '@safetygram/shared'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { BarList, C1, C2, CDEL, ChartTitle, ColumnChart, fmtTalk, Heatmap, monthName, monthTick, SplitBar, StatTile } from '../components/Charts'
import { tzOffset } from '../components/PrivateStats'
import { Avatar, Badge, Card, Empty, ErrorBox, Loading, PageHeader } from '../components/ui'
import { api, qs } from '../lib/api'
import { fmtAgo, fmtBytes, fmtNum, KIND_LABEL, MESSAGE_KIND } from '../lib/format'
import { useAppState } from '../lib/state'

const CHAT_KIND: Record<StatsOverviewDTO['chatKinds'][number]['kind'], string> = {
  private: 'Private chats',
  bot: 'Bots',
  group: 'Groups',
  channel: 'Channels',
}

const day = (unixSec: number | null) => unixSec === null ? '—' : new Date(unixSec * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

export function StatsPage() {
  const { accountId } = useAppState()
  const tz = tzOffset()
  const res = useQuery({
    queryKey: ['stats-overview', accountId, tz],
    queryFn: () => api.get<StatsOverviewDTO>(`/api/stats/overview${qs({ account: accountId, tz })}`),
  })
  return (
    <>
      <PageHeader title="Stats" subtitle="Charts of the archive. Times are in your time zone." />
      {res.isPending ? <Loading /> : res.error ? <ErrorBox error={res.error} /> : <StatsBody s={res.data} />}
    </>
  )
}

function StatsBody({ s }: { s: StatsOverviewDTO }) {
  const t = s.totals
  if (!t.messages) return <Empty title="No messages logged yet" />
  const p = s.private
  const pTotal = p.messages.you + p.messages.them
  const legend = [
    { label: 'You', color: C2 },
    { label: 'Them', color: C1 },
  ]
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatTile c={0} label="Messages" value={fmtNum(t.messages)} sub={`${fmtNum(t.edited)} edited`} />
        <StatTile c={2} label="Deleted messages" value={fmtNum(t.deleted)} sub={`${((t.deleted / t.messages) * 100).toFixed(1)}% of messages`} />
        <StatTile c={1} label="Chats" value={fmtNum(t.chats)} sub={t.wipedChats ? `${fmtNum(t.wipedChats)} wiped` : undefined} />
        <StatTile c={4} label="People" value={fmtNum(t.people)} sub={t.deletedAccounts ? `${fmtNum(t.deletedAccounts)} deleted accounts` : undefined} />
        <StatTile c={3} label="Private chats" value={fmtNum(p.chats)} sub={`${fmtNum(pTotal)} messages`} />
        <StatTile c={5} label="Calls in private chats" value={fmtNum(p.calls.total)} sub={p.calls.total ? `${fmtTalk(p.calls.seconds)} talked` : undefined} />
        <StatTile c={6} label="Media saved" value={fmtNum(t.mediaStored)} sub={fmtBytes(t.mediaBytes)} />
        <StatTile c={7} label="Database" value={fmtBytes(t.dbBytes)} />
      </div>

      <Card title="All chats">
        <div className="space-y-8">
          <div>
            <ChartTitle
              legend={[
                { label: 'Messages', color: C1 },
                { label: 'Deleted', color: CDEL },
              ]}
            >
              Messages per month
            </ChartTitle>
            <ColumnChart
              height={160}
              columns={s.months.map((m, i) => ({
                tick: monthTick(m.month, i, s.months.length),
                title: monthName(m.month),
                parts: [
                  { value: m.messages - m.deleted, color: C1, name: 'Kept' },
                  { value: m.deleted, color: CDEL, name: 'Deleted' },
                ],
              }))}
            />
          </div>
          <div>
            <ChartTitle>When messages are sent</ChartTitle>
            <Heatmap grid={s.heat} />
          </div>
        </div>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Kinds of chats">
          <BarList
            rows={s.chatKinds.map((k) => ({
              key: k.kind,
              label: CHAT_KIND[k.kind],
              value: k.messages,
              sub: `${fmtNum(k.messages)} in ${fmtNum(k.chats)} chat${k.chats === 1 ? '' : 's'}`,
            }))}
          />
        </Card>
        <Card title="Kinds of messages">
          <BarList rows={s.messageKinds.slice(0, 10).map((k) => ({ key: k.kind, label: MESSAGE_KIND[k.kind] ?? k.kind, value: k.count }))} />
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Busiest groups and channels">
          {s.topChats.length === 0 ? (
            <p className="text-sm text-zinc-500">No groups or channels logged.</p>
          ) : (
            <BarList
              rows={s.topChats.map((c) => ({
                key: `${c.accountId}:${c.chatId}`,
                label: (
                  <Link to={`/chats/${c.accountId}/${c.chatId}/info`} className="hover:underline" title={`${c.title} (${KIND_LABEL[c.kind]})`}>
                    {c.title}
                  </Link>
                ),
                value: c.messages,
              }))}
            />
          )}
        </Card>
        <Card title="Saved media">
          {s.media.length === 0 ? (
            <p className="text-sm text-zinc-500">No media saved.</p>
          ) : (
            <BarList rows={s.media.map((m) => ({ key: m.kind, label: m.kind.replace('_', ' '), value: m.bytes, sub: `${fmtNum(m.count)} · ${fmtBytes(m.bytes)}` }))} />
          )}
        </Card>
      </div>

      <div className="pt-2">
        <h2 className="m-title text-lg font-semibold tracking-tight">Private chats</h2>
        <p className="text-sm text-zinc-500">Chats with one person. Bot chats are left out.</p>
      </div>

      {p.chats === 0 ? (
        <Empty title="No private chats logged" />
      ) : (
        <>
          <Card title="You and them">
            <div className="space-y-8">
              <div className="grid gap-x-8 gap-y-4 sm:grid-cols-3">
                <SplitBar label="Messages" you={p.messages.you} them={p.messages.them} themName="Them" />
                <SplitBar label="Deleted messages" you={p.deleted.you} them={p.deleted.them} themName="Them" />
                <SplitBar label="Edited messages" you={p.edited.you} them={p.edited.them} themName="Them" />
              </div>
              <div>
                <ChartTitle legend={legend}>Messages per month</ChartTitle>
                <ColumnChart
                  height={160}
                  columns={p.months.map((m, i) => ({
                    tick: monthTick(m.month, i, p.months.length),
                    title: monthName(m.month),
                    parts: [
                      { value: m.you, color: C2, name: 'You' },
                      { value: m.them, color: C1, name: 'Them' },
                    ],
                  }))}
                />
              </div>
              <div className="grid gap-8 lg:grid-cols-[2fr_1fr]">
                <div>
                  <ChartTitle>When private messages are sent</ChartTitle>
                  <Heatmap grid={p.heat} />
                </div>
                <div>
                  <ChartTitle>New private chats per year</ChartTitle>
                  <ColumnChart
                    height={120}
                    columns={p.newPerYear.map((y) => ({
                      tick: p.newPerYear.length > 8 ? `’${String(y.year).slice(2)}` : String(y.year),
                      title: String(y.year),
                      parts: [{ value: y.count, color: C1, name: 'First message that year' }],
                    }))}
                  />
                </div>
              </div>
              {p.calls.total > 0 && (
                <div className="text-sm">
                  <ChartTitle>Calls</ChartTitle>
                  {fmtNum(p.calls.total)} calls: {fmtNum(p.calls.answered)} answered, {fmtNum(p.calls.missed)} missed, {fmtNum(p.calls.video)} with video.{' '}
                  {fmtTalk(p.calls.seconds)} talked.
                </div>
              )}
            </div>
          </Card>

          <Card title="Private chats with the most messages">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-zinc-500">
                  <tr>
                    <th className="pr-4 pb-2 font-medium">Person</th>
                    <th className="pr-4 pb-2 text-right font-medium">Messages</th>
                    <th className="w-40 pr-4 pb-2 font-medium">You · them</th>
                    <th className="pr-4 pb-2 text-right font-medium">Deleted</th>
                    <th className="pr-4 pb-2 font-medium">First</th>
                    <th className="pb-2 font-medium">Latest</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                  {p.top.map((c) => {
                    const n = c.messages.you + c.messages.them
                    return (
                      <tr key={`${c.accountId}:${c.chatId}`}>
                        <td className="py-1.5 pr-4">
                          <Link to={c.person ? `/people/${c.person.userId}` : `/chats/${c.accountId}/${c.chatId}`} className="flex min-w-0 items-center gap-2 hover:underline">
                            <Avatar id={c.person?.userId ?? c.chatId} name={c.title} mediaId={c.person?.photoMediaId} deleted={!!c.person?.deletedAt} size={28} />
                            <span className="truncate">{c.title}</span>
                            {c.person?.deletedAt && <Badge tone="violet">deleted</Badge>}
                          </Link>
                        </td>
                        <td className="py-1.5 pr-4 text-right tabular-nums">
                          <Link to={`/chats/${c.accountId}/${c.chatId}`} className="hover:underline" title="Open the chat">
                            {fmtNum(n)}
                          </Link>
                        </td>
                        <td className="py-1.5 pr-4">
                          <div
                            className="m-split flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-[var(--chart-empty)]"
                            title={`You: ${fmtNum(c.messages.you)} · Them: ${fmtNum(c.messages.them)}`}
                          >
                            {c.messages.you > 0 && <div style={{ width: `${(c.messages.you / n) * 100}%`, background: C2 }} />}
                            {c.messages.them > 0 && <div className="flex-1" style={{ background: C1 }} />}
                          </div>
                        </td>
                        <td className="py-1.5 pr-4 text-right text-zinc-500 tabular-nums">{c.deleted ? fmtNum(c.deleted) : '—'}</td>
                        <td className="py-1.5 pr-4 whitespace-nowrap text-zinc-500">{day(c.firstMessageAt)}</td>
                        <td className="py-1.5 whitespace-nowrap text-zinc-500">{day(c.lastMessageAt)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
      <p className="text-xs text-zinc-500">Worked out {fmtAgo(s.generatedAt)}. The numbers are kept for 5 minutes.</p>
    </div>
  )
}
