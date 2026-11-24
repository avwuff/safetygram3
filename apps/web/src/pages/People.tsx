import type { IdentityDTO, UserDetailDTO } from '@safetygram/shared'
import { useQuery } from '@tanstack/react-query'
import { Ghost, Search, Users } from 'lucide-react'
import { useState } from 'react'
import { Link, useParams } from 'react-router'
import { PersonActions } from '../components/Consolidate'
import { Avatar, Badge, Card, Empty, Input, Loading, PageHeader, Tabs } from '../components/ui'
import { api, qs } from '../lib/api'
import { fmtAgo, fmtFull, fmtNum, KIND_LABEL } from '../lib/format'

type Person = IdentityDTO & { lastActiveAt: number | null; messageCount: number }

export function PeoplePage() {
  const [q, setQ] = useState('')
  const [tab, setTab] = useState<'all' | 'deleted'>('all')
  const res = useQuery({
    queryKey: ['users', q, tab],
    queryFn: () => api.get<Person[]>(`/api/users${qs({ q, deleted: tab === 'deleted', limit: 500 })}`),
    placeholderData: (p) => p,
  })
  return (
    <>
      <PageHeader title="People" subtitle="Everyone you've talked to. Names are kept even after someone deletes their account." />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="relative max-w-sm flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-zinc-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, @username or phone" className="pl-9" />
        </div>
        <Tabs
          value={tab}
          onChange={setTab}
          options={[
            { value: 'all', label: 'Everyone' },
            { value: 'deleted', label: 'Deleted accounts' },
          ]}
        />
      </div>
      <div className="rounded-xl bg-white ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
        {res.isPending ? (
          <Loading />
        ) : !res.data?.length ? (
          <Empty icon={tab === 'deleted' ? <Ghost className="size-8" /> : <Users className="size-8" />} title={tab === 'deleted' ? 'No deleted accounts' : 'Nobody found'} />
        ) : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {res.data.map((p) => (
              <li key={p.userId}>
                <Link to={`/people/${p.userId}`} className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/60">
                  <Avatar id={p.userId} name={p.displayName} mediaId={p.photoMediaId} deleted={!!p.deletedAt} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">{p.displayName}</span>
                      {p.deletedAt && <Badge tone="violet">deleted {fmtAgo(p.deletedAt)}</Badge>}
                      {p.isBot && <Badge>bot</Badge>}
                    </div>
                    <div className="truncate text-xs text-zinc-500">
                      {[p.username && `@${p.username}`, p.phone && `+${p.phone}`, `${fmtNum(p.messageCount)} messages`].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <span className="shrink-0 text-xs text-zinc-500">{p.lastActiveAt ? `active ${fmtAgo(p.lastActiveAt)}` : ''}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}

export function PersonPage() {
  const { id } = useParams()
  const res = useQuery({ queryKey: ['user', id], queryFn: () => api.get<UserDetailDTO>(`/api/users/${id}`) })
  if (res.isPending) return <Loading />
  if (!res.data) return <Empty title="Person not found" />
  const u = res.data
  const ident = u.identity
  return (
    <div className="space-y-5">
      <div className="flex items-center gap-4">
        <Avatar id={ident.userId} name={ident.displayName} mediaId={ident.photoMediaId} deleted={!!ident.deletedAt} size={72} />
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">{ident.displayName}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-zinc-500">
            {ident.username && <span>@{ident.username}</span>}
            {ident.phone && <span>+{ident.phone}</span>}
            <span>ID {ident.userId}</span>
            {ident.isBot && <Badge>bot</Badge>}
            {ident.placeholder && <Badge title="Created by an import that couldn't identify this person">from an import</Badge>}
            {ident.customName && <Badge title="A name you set">renamed</Badge>}
          </div>
        </div>
        <div className="ml-auto flex shrink-0 flex-wrap gap-2">
          <PersonActions person={ident} size="md" />
        </div>
      </div>
      {ident.deletedAt && (
        <div className="rounded-xl bg-violet-50 p-4 text-sm text-violet-900 ring-1 ring-violet-200 dark:bg-violet-500/10 dark:text-violet-200 dark:ring-violet-500/30">
          <div className="font-semibold">👻 This account was deleted</div>
          <div className="mt-1">
            Noticed {fmtFull(ident.deletedAt)}
            {u.deletedHow === 'refresh_sweep' && ' during a periodic check, so it may have happened a little earlier'}
            {u.deletedHow === 'imported' && ' from a backup'}
            {u.lastActiveAt && `. Last seen active ${fmtFull(u.lastActiveAt)}`}. Telegram now shows them as “Deleted Account”;{' '}
            {ident.customName ? 'the name above is one you set.' : ident.firstName || ident.lastName ? 'the name above is the last one Safetygram saw.' : 'their name was never seen. Use “Set name” or merge them into the person they were.'}
          </div>
        </div>
      )}
      {u.possibleSuccessors.length > 0 && (
        <Card title="Possibly the same person">
          <p className="mb-3 text-sm text-zinc-500">These accounts appeared later with the same phone number.</p>
          <div className="flex flex-wrap gap-3">
            {u.possibleSuccessors.map((s) => (
              <Link key={s.userId} to={`/people/${s.userId}`} className="flex items-center gap-2 rounded-lg px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800">
                <Avatar id={s.userId} name={s.displayName} mediaId={s.photoMediaId} size={28} /> {s.displayName}
              </Link>
            ))}
          </div>
        </Card>
      )}
      <Card title="Chats">
        {u.chats.length === 0 ? (
          <p className="text-sm text-zinc-500">No logged chats with this person.</p>
        ) : (
          <ul className="space-y-1">
            {u.chats.map((c) => (
              <li key={`${c.accountId}:${c.chatId}`}>
                <Link to={`/chats/${c.accountId}/${c.chatId}`} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800">
                  <Badge>{KIND_LABEL[c.kind]}</Badge>
                  <span className="truncate">{c.title}</span>
                  <span className="ml-auto text-xs text-zinc-500">{fmtNum(c.messageCount)} messages</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Profile history">
        {u.snapshots.length === 0 ? (
          <p className="text-sm text-zinc-500">No history recorded.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-zinc-500">
                <tr>
                  <th className="pr-4 pb-2 font-medium">Seen</th>
                  <th className="pr-4 pb-2 font-medium">Name</th>
                  <th className="pr-4 pb-2 font-medium">Username</th>
                  <th className="pr-4 pb-2 font-medium">Phone</th>
                  <th className="pb-2 font-medium">Bio</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {u.snapshots.map((s) => (
                  <tr key={`${s.accountId}:${s.observedAt}`} className="align-top">
                    <td className="py-2 pr-4 whitespace-nowrap text-zinc-500">{fmtFull(s.observedAt)}</td>
                    {s.userType === 'deleted' ? (
                      <td colSpan={4} className="py-2 font-medium text-violet-700 dark:text-violet-300">
                        Account deleted
                      </td>
                    ) : (
                      <>
                        <td className="py-2 pr-4">{[s.firstName, s.lastName].filter(Boolean).join(' ') || '—'}</td>
                        <td className="py-2 pr-4">{s.username ? `@${s.username}` : '—'}</td>
                        <td className="py-2 pr-4">{s.phone ? `+${s.phone}` : '—'}</td>
                        <td className="py-2 whitespace-pre-wrap">{s.bio || '—'}</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <div className="text-xs text-zinc-500">First seen {fmtFull(u.firstSeenAt)}</div>
    </div>
  )
}
