import type { PrivateChatStatsDTO } from '@safetygram/shared'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { api, qs } from '../lib/api'
import { fmtFull, fmtNum, MESSAGE_KIND } from '../lib/format'
import { C1, C2, ChartTitle, ColumnChart, fmtSpan, fmtTalk, fmtWait, monthName, monthTick, SplitBar, StatTile, WEEKDAYS } from './Charts'
import { Card } from './ui'

/** The viewer's offset from UTC in minutes, for the server's charts by hour and day. */
export const tzOffset = () => -new Date().getTimezoneOffset()

/** "15 Mar 2024" from "2024-03-15". */
export const fmtDayKey = (key: string) => new Date(`${key}T00:00:00Z`).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })

/** Stats for the private chats with a person, one card each. */
export function PrivateChatStats({ userId, name }: { userId: number; name: string }) {
  const tz = tzOffset()
  const res = useQuery({
    queryKey: ['private-stats', userId, tz],
    queryFn: () => api.get<PrivateChatStatsDTO[]>(`/api/users/${userId}/private-stats${qs({ tz })}`),
  })
  if (!res.data?.length) return null
  const many = res.data.length > 1
  return (
    <>
      {res.data.map((s) => (
        <PrivateChatCard key={`${s.accountId}:${s.chatId}`} s={s} name={name} title={many ? `Private chat stats · ${s.title}` : 'Private chat stats'} />
      ))}
    </>
  )
}

function PrivateChatCard({ s, name, title }: { s: PrivateChatStatsDTO; name: string; title: string }) {
  const chatUrl = `/chats/${s.accountId}/${s.chatId}`
  const total = s.messages.you + s.messages.them
  const deleted = s.deleted.you + s.deleted.them
  const span = s.firstMessageAt && s.lastMessageAt ? Math.max(1, Math.round((s.lastMessageAt - s.firstMessageAt) / 86400)) : 0
  const parts = (v: { you: number; them: number }) => [
    { value: v.you, color: C2, name: 'You' },
    { value: v.them, color: C1, name },
  ]
  const legend = [
    { label: 'You', color: C2 },
    { label: name, color: C1 },
  ]
  const kindRows = s.kinds.filter((k) => k.kind !== 'service')
  return (
    <Card title={title}>
      <div className="space-y-6">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <StatTile c={0} label="Messages" value={fmtNum(total)} sub={s.activeDays ? `on ${fmtNum(s.activeDays)} days` : undefined} />
          <StatTile c={2} label="Deleted" value={fmtNum(deleted)} sub={total ? `${((deleted / total) * 100).toFixed(1)}% of messages` : undefined} />
          <StatTile c={1} label="Edited" value={fmtNum(s.edited.you + s.edited.them)} />
          <StatTile c={3} label="With media" value={fmtNum(s.withMedia.you + s.withMedia.them)} />
          <StatTile
            c={5}
            label="Calls"
            value={fmtNum(s.calls.total)}
            sub={s.calls.total ? `${fmtNum(s.calls.answered)} answered · ${fmtTalk(s.calls.seconds)} talked` : undefined}
          />
          <StatTile c={6} label="Logged over" value={span ? fmtSpan(span) : '—'} />
        </div>

        <div className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
          <SplitBar label="Messages" you={s.messages.you} them={s.messages.them} themName={name} />
          <SplitBar label="Characters written" you={s.characters.you} them={s.characters.them} themName={name} />
          <SplitBar label="Conversations started" you={s.conversationStarts.you} them={s.conversationStarts.them} themName={name} />
          <SplitBar label="Deleted messages" you={s.deleted.you} them={s.deleted.them} themName={name} />
        </div>

        <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-xs text-zinc-500">Typical reply time</dt>
            <dd>
              You: {fmtWait(s.medianReply.you)} · {name}: {fmtWait(s.medianReply.them)}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-zinc-500">Busiest day</dt>
            <dd>{s.busiestDay ? `${fmtDayKey(s.busiestDay.day)}: ${fmtNum(s.busiestDay.count)} messages` : '—'}</dd>
          </div>
          <div>
            <dt className="text-xs text-zinc-500">Most days in a row</dt>
            <dd>
              {s.longestStreak ? `${fmtNum(s.longestStreak.days)} (${fmtDayKey(s.longestStreak.from)} to ${fmtDayKey(s.longestStreak.to)})` : '—'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-zinc-500">First message</dt>
            <dd>
              {s.firstMessageAt ? (
                <Link to={`${chatUrl}?from=start`} className="hover:underline">
                  {fmtFull(s.firstMessageAt * 1000)}
                </Link>
              ) : (
                '—'
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-zinc-500">Latest message</dt>
            <dd>
              {s.lastMessageAt ? (
                <Link to={chatUrl} className="hover:underline">
                  {fmtFull(s.lastMessageAt * 1000)}
                </Link>
              ) : (
                '—'
              )}
            </dd>
          </div>
        </dl>

        {s.months.length > 1 && (
          <div>
            <ChartTitle legend={legend}>Messages per month</ChartTitle>
            <ColumnChart
              columns={s.months.map((m, i) => ({
                tick: monthTick(m.month, i, s.months.length),
                title: m.deleted ? `${monthName(m.month)} · ${fmtNum(m.deleted)} deleted` : monthName(m.month),
                parts: parts(m),
              }))}
            />
          </div>
        )}

        <div className="grid gap-6 sm:grid-cols-2">
          <div>
            <ChartTitle legend={legend}>Time of day</ChartTitle>
            <ColumnChart
              height={110}
              columns={s.hours.map((h, i) => ({
                tick: i % 6 === 0 ? `${i}h` : null,
                title: `${String(i).padStart(2, '0')}:00–${String((i + 1) % 24).padStart(2, '0')}:00`,
                parts: parts(h),
              }))}
            />
          </div>
          <div>
            <ChartTitle legend={legend}>Day of the week</ChartTitle>
            <ColumnChart
              height={110}
              columns={[1, 2, 3, 4, 5, 6, 0].map((d) => ({ tick: WEEKDAYS[d]!.slice(0, 3), title: WEEKDAYS[d]!, parts: parts(s.weekdays[d]!) }))}
            />
          </div>
        </div>

        {kindRows.length > 0 && (
          <div>
            <ChartTitle>Kinds of messages</ChartTitle>
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-zinc-500">
                <tr>
                  <th className="pb-1 font-medium">Kind</th>
                  <th className="pb-1 text-right font-medium">You</th>
                  <th className="pb-1 text-right font-medium">{name}</th>
                </tr>
              </thead>
              <tbody>
                {kindRows.map((k) => (
                  <tr key={k.kind}>
                    <td className="py-0.5">{MESSAGE_KIND[k.kind] ?? k.kind}</td>
                    <td className="py-0.5 text-right text-zinc-500 tabular-nums">{k.you ? fmtNum(k.you) : '—'}</td>
                    <td className="py-0.5 text-right text-zinc-500 tabular-nums">{k.them ? fmtNum(k.them) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-xs text-zinc-500">
          Times are in your time zone. A conversation starts after 6 hours without messages. Reply time is the median time to answer, counting answers within 12 hours.
        </p>
      </div>
    </Card>
  )
}
