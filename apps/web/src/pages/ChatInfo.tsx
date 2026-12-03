import type { ChatInfoDTO } from '@safetygram/shared'
import { useQuery } from '@tanstack/react-query'
import { MessagesSquare, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Link, useParams } from 'react-router'
import { DeleteChatModal } from '../components/Consolidate'
import { IconThumb } from '../components/IconThumb'
import { Avatar, Badge, Button, Card, Empty, ErrorBox, Input, Loading } from '../components/ui'
import { api } from '../lib/api'
import { fmtAgo, fmtFull, fmtNum, KIND_LABEL } from '../lib/format'

const MESSAGE_KIND: Record<string, string> = {
  text: 'Text',
  photo: 'Photos',
  video: 'Videos',
  animation: 'GIFs',
  sticker: 'Stickers',
  voice: 'Voice messages',
  video_note: 'Video messages',
  audio: 'Audio',
  document: 'Files',
  poll: 'Polls',
  location: 'Locations',
  contact: 'Contacts',
  dice: 'Dice',
  call: 'Calls',
  service: 'Service messages',
  rich: 'Rich messages',
  expired_media: 'Expired media',
  other: 'Other',
}

const day = (unixSec: number) => new Date(unixSec * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

/** An overview tile (the same as the dashboard's, so themes style it alike). */
function Stat({ label, value, sub, c }: { label: string; value: string; sub?: string; c: number }) {
  return (
    <div data-c={c} className="m-stat h-full rounded-xl bg-white p-4 ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
      <div className="m-stat-label text-xs font-medium text-zinc-500">{label}</div>
      <div className="m-stat-value mt-1 truncate text-2xl font-semibold tabular-nums">{value}</div>
      {sub && <div className="m-stat-sub relative z-10 mt-0.5 truncate text-xs text-zinc-500">{sub}</div>}
    </div>
  )
}

/** "3 years" / "5 months" / "12 days". */
function duration(days: number): string {
  if (days >= 730) return `${(days / 365.25).toFixed(1)} years`
  if (days >= 60) return `${Math.round(days / 30.44)} months`
  return `${days} day${days === 1 ? '' : 's'}`
}

type Announced = ({ kind: 'title' } & ChatInfoDTO['renames'][number]) | ({ kind: 'photo' } & ChatInfoDTO['photoChanges'][number])

/** What is known about a group or channel: names over time, members, activity. */
export function ChatInfoPage() {
  const { account, chat } = useParams()
  const res = useQuery({ queryKey: ['chat-info', account, chat], queryFn: () => api.get<ChatInfoDTO>(`/api/chats/${account}/${chat}/info`) })
  const [q, setQ] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  if (res.isPending) return <Loading />
  if (res.error) return <ErrorBox error={res.error} />
  const info = res.data
  const c = info.chat
  const chatUrl = `/chats/${c.accountId}/${c.chatId}`
  const span = info.firstMessageAt && info.lastMessageAt ? Math.max(1, Math.round((info.lastMessageAt - info.firstMessageAt) / 86400)) : 0
  const maxYear = Math.max(1, ...info.years.map((y) => y.count))
  const n = q.trim().toLowerCase()
  const members = info.members.filter((m) => !n || m.person.displayName.toLowerCase().includes(n) || m.person.username?.toLowerCase().includes(n))
  // Renames and photo changes announced by service messages, in the order they happened.
  const announced: Announced[] = [
    ...info.renames.map((r) => ({ kind: 'title' as const, ...r })),
    ...info.photoChanges.map((p) => ({ kind: 'photo' as const, ...p })),
  ].sort((a, b) => a.date - b.date)

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-4">
        <Avatar id={c.chatId} name={c.title} mediaId={c.photoMediaId} size={72} />
        <div className="min-w-0 flex-1 basis-48">
          <h1 className="m-title text-xl font-semibold tracking-tight break-words">{c.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-zinc-500">
            <Badge>{KIND_LABEL[c.kind]}</Badge>
            <span>ID {c.chatId}</span>
            {c.customTitle && <Badge title={c.telegramTitle ? `Telegram calls it “${c.telegramTitle}”` : 'A name you set'}>renamed by you</Badge>}
            {c.wipedAt && (
              <Badge tone="red">
                <Trash2 className="size-3" /> wiped {fmtFull(c.wipedAt)}
              </Badge>
            )}
          </div>
        </div>
        <div className="shrink-0">
          <Link to={chatUrl}>
            <Button variant="primary">
              <MessagesSquare className="size-4" /> Open chat
            </Button>
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <Stat c={0} label="Messages" value={fmtNum(info.stats.messages)} sub={info.stats.activeDays ? `on ${fmtNum(info.stats.activeDays)} days` : undefined} />
        <Stat
          c={2}
          label="Deleted"
          value={fmtNum(info.stats.deleted)}
          sub={info.stats.messages ? `${((info.stats.deleted / info.stats.messages) * 100).toFixed(1)}% of messages` : undefined}
        />
        <Stat c={1} label="Edited" value={fmtNum(info.stats.edited)} />
        <Stat c={3} label="With media" value={fmtNum(info.stats.withMedia)} />
        <Stat c={5} label="Members seen" value={fmtNum(info.memberCount)} sub={info.joins || info.leaves ? `${fmtNum(info.joins)} joins · ${fmtNum(info.leaves)} leaves` : undefined} />
        <Stat c={6} label="Logged over" value={span ? duration(span) : '—'} />
      </div>

      <Card title="Timeline">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-xs text-zinc-500">First message</dt>
            <dd>
              {info.firstMessageAt ? (
                <Link to={`${chatUrl}?from=start`} className="hover:underline">
                  {fmtFull(info.firstMessageAt * 1000)}
                </Link>
              ) : (
                '—'
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-zinc-500">Latest message</dt>
            <dd>
              {info.lastMessageAt ? (
                <Link to={chatUrl} className="hover:underline" title={fmtAgo(info.lastMessageAt * 1000)}>
                  {fmtFull(info.lastMessageAt * 1000)}
                </Link>
              ) : (
                '—'
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-zinc-500">First seen</dt>
            <dd>{fmtFull(info.firstSeenAt)}</dd>
          </div>
        </dl>
        {info.years.length > 0 && (
          <div className="mt-5 space-y-1.5">
            <div className="text-xs font-medium text-zinc-500">Messages per year</div>
            {info.years.map((y) => (
              <div key={y.year} className="flex items-center gap-3 text-sm">
                <Link to={`${chatUrl}?at=${Math.floor(new Date(y.year, 0, 1).getTime() / 1000)}`} className="w-12 shrink-0 tabular-nums hover:underline">
                  {y.year}
                </Link>
                <div className="m-bar h-4 flex-1 overflow-hidden rounded bg-zinc-100 dark:bg-zinc-800">
                  <div className="flex h-full" style={{ width: `${(y.count / maxYear) * 100}%` }}>
                    <div className="m-bar-fill h-full bg-brand-500" style={{ width: `${((y.count - y.deleted) / y.count) * 100}%` }} />
                    <div className="m-bar-del h-full bg-red-400" style={{ width: `${(y.deleted / y.count) * 100}%` }} title={`${fmtNum(y.deleted)} deleted`} />
                  </div>
                </div>
                <span className="w-28 shrink-0 text-right text-xs text-zinc-500 tabular-nums">
                  {fmtNum(y.count)}
                  {y.deleted ? ` · ${fmtNum(y.deleted)} del.` : ''}
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Name history">
          {info.titles.length === 0 && announced.length === 0 ? (
            <p className="text-sm text-zinc-500">No names recorded.</p>
          ) : (
            <div className="space-y-4">
              {info.titles.length > 0 && (
                <ol className="space-y-2">
                  {info.titles.map((t, i) => {
                    const prev = info.titles[i - 1]
                    const renamed = prev && prev.title !== t.title
                    const photoChanged = prev && prev.photoMediaId !== t.photoMediaId
                    const icon = t.photoMediaId ? 'icon changed' : 'icon removed'
                    const change = [renamed && 'renamed', photoChanged && icon].filter(Boolean).join(' and ')
                    const what = i === 0 ? 'First seen' : change ? `${change[0]!.toUpperCase()}${change.slice(1)}, seen` : 'Seen'
                    return (
                      <li key={t.observedAt} className="flex items-center gap-3 text-sm">
                        <IconThumb id={c.chatId} name={t.title ?? c.title} mediaId={t.photoMediaId} size={32} caption={`${t.title ?? c.title} · ${fmtFull(t.observedAt)}`} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium">
                            {t.title ?? <em className="opacity-60">(no title)</em>}
                            {i === info.titles.length - 1 && (
                              <span className="ml-2">
                                <Badge tone="blue">current</Badge>
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-zinc-500">
                            {what} {fmtFull(t.observedAt)} · {t.source}
                          </div>
                        </div>
                      </li>
                    )
                  })}
                </ol>
              )}
              {announced.length > 0 && (
                <div>
                  <div className="mb-1 text-xs font-medium text-zinc-500">Changes announced in the chat</div>
                  <ul className="space-y-2 text-sm">
                    {announced.map((r, i) => (
                      <li key={i} className="flex items-center gap-3">
                        {r.kind === 'photo' && !r.removed && <IconThumb id={c.chatId} name={c.title} mediaId={r.photoMediaId} size={32} caption={`${c.title} · ${fmtFull(r.date * 1000)}`} />}
                        <div className="min-w-0 flex-1">
                          <div className="text-xs text-zinc-500">{fmtFull(r.date * 1000)}</div>
                          <div>
                            {r.by ? (
                              <Link to={`/people/${r.by.userId}`} className="font-medium hover:underline">
                                {r.by.displayName}
                              </Link>
                            ) : (
                              'Someone'
                            )}{' '}
                            {r.kind === 'title' ? (
                              <>
                                renamed it to <span className="font-medium">“{r.title}”</span>
                              </>
                            ) : r.removed ? (
                              'removed the icon'
                            ) : (
                              'changed the icon'
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </Card>

        <Card title="Kinds of messages">
          {info.kinds.length === 0 ? (
            <p className="text-sm text-zinc-500">No messages logged.</p>
          ) : (
            <ul className="space-y-1 text-sm">
              {info.kinds.map((k) => (
                <li key={k.kind} className="flex items-center gap-3">
                  <span className="flex-1">{MESSAGE_KIND[k.kind] ?? k.kind}</span>
                  <span className="text-zinc-500 tabular-nums">{fmtNum(k.count)}</span>
                  <span className="w-12 text-right text-xs text-zinc-400 tabular-nums">{((k.count / info.stats.messages) * 100).toFixed(1)}%</span>
                </li>
              ))}
            </ul>
          )}
          {info.sources.length > 0 && (
            <div className="mt-4 border-t border-zinc-100 pt-3 text-xs text-zinc-500 dark:border-zinc-800">
              <div className="mb-1 font-medium">Where the messages came from</div>
              {info.sources.map((s, i) => (
                <div key={i} className="flex gap-3">
                  <span className="flex-1 truncate">{s.kind === 'live' ? 'Live session' : s.label || s.kind}</span>
                  <span className="tabular-nums">{fmtNum(s.messages)}</span>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <Card
        title={`Members seen (${fmtNum(info.memberCount)})`}
        actions={
          info.members.length > 10 ? (
            <div className="w-56 shrink-0">
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a member" />
            </div>
          ) : undefined
        }
      >
        {info.members.length === 0 ? (
          <Empty title="No members with logged messages" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-zinc-500">
                <tr>
                  <th className="pr-4 pb-2 font-medium">Person</th>
                  <th className="pr-4 pb-2 text-right font-medium">Messages</th>
                  <th className="pr-4 pb-2 text-right font-medium">Deleted</th>
                  <th className="pr-4 pb-2 font-medium">First</th>
                  <th className="pb-2 font-medium">Latest</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {members.map((m) => (
                  <tr key={m.person.userId}>
                    <td className="py-1.5 pr-4">
                      <Link to={`/people/${m.person.userId}`} className="flex min-w-0 items-center gap-2 hover:underline">
                        <Avatar id={m.person.userId} name={m.person.displayName} mediaId={m.person.photoMediaId} deleted={!!m.person.deletedAt} size={28} />
                        <span className="truncate">{m.person.displayName}</span>
                        {m.isOwner && <Badge tone="blue">you</Badge>}
                        {m.person.deletedAt && <Badge>deleted account</Badge>}
                      </Link>
                    </td>
                    <td className="py-1.5 pr-4 text-right tabular-nums">
                      <Link to={`${chatUrl}?sender=${m.person.userId}`} className="hover:underline" title="Show only their messages">
                        {fmtNum(m.messages)}
                      </Link>
                    </td>
                    <td className="py-1.5 pr-4 text-right text-zinc-500 tabular-nums">{m.deleted ? fmtNum(m.deleted) : '—'}</td>
                    <td className="py-1.5 pr-4 whitespace-nowrap text-zinc-500">{day(m.firstAt)}</td>
                    <td className="py-1.5 whitespace-nowrap text-zinc-500">{day(m.lastAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {info.members.length < info.memberCount && (
              <p className="mt-2 text-xs text-zinc-500">Showing the {fmtNum(info.members.length)} members with the most messages.</p>
            )}
          </div>
        )}
      </Card>

      <Card title="Delete">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-xl text-sm text-zinc-600 dark:text-zinc-400">
            Permanently delete this chat from the archive, with its messages, history and files not used elsewhere. People in the chat are kept.
          </p>
          <Button variant="danger" onClick={() => setDeleteOpen(true)}>
            <Trash2 className="size-4" /> Permanently delete chat
          </Button>
        </div>
      </Card>
      <DeleteChatModal open={deleteOpen} onClose={() => setDeleteOpen(false)} chat={c} />
    </div>
  )
}
