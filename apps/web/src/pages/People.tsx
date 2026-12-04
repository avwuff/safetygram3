import type { IdentityDTO, PeopleSort, UserDetailDTO } from '@safetygram/shared'
import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Ghost, Merge, Search, Users } from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { PersonActions } from '../components/Consolidate'
import { IconThumb } from '../components/IconThumb'
import { PrivateChatStats } from '../components/PrivateStats'
import { Avatar, Badge, Card, cx, Empty, Input, Loading, PageHeader, Select, Tabs } from '../components/ui'
import { api, qs } from '../lib/api'
import { fmtAgo, fmtFull, fmtNum, KIND_LABEL } from '../lib/format'
import { useHistoryScroll } from '../lib/memory'

type Person = IdentityDTO & { lastActiveAt: number | null; messageCount: number; mergedCount: number }

const SORT_LABEL: Record<PeopleSort, string> = {
  active: 'Recently active',
  deleted: 'Recently deleted',
  messages_desc: 'Most messages',
  messages_asc: 'Fewest messages',
  merged: 'Most merged',
  name: 'Name (A–Z)',
}

type PeopleTab = 'all' | 'private' | 'deleted'
const TABS: PeopleTab[] = ['all', 'private', 'deleted']

export function PeoplePage() {
  // The search, tab and sort live in the address, so Back comes back to them.
  const [sp, setSp] = useSearchParams()
  const q = sp.get('q') ?? ''
  const tab: PeopleTab = TABS.find((t) => t === sp.get('tab')) ?? 'all'
  const chosen = (Object.keys(SORT_LABEL) as PeopleSort[]).find((s) => s === sp.get('sort')) ?? null
  const set = (changes: Record<string, string | null>) =>
    setSp(
      (prev) => {
        const next = new URLSearchParams(prev)
        for (const [k, v] of Object.entries(changes)) v ? next.set(k, v) : next.delete(k)
        return next
      },
      { replace: true },
    )
  const setQ = (v: string) => set({ q: v || null })
  const setSort = (s: PeopleSort) => set({ sort: s })
  const timeSort: PeopleSort = tab === 'deleted' ? 'deleted' : 'active'
  const sort: PeopleSort = chosen === 'active' || chosen === 'deleted' ? timeSort : (chosen ?? timeSort)
  const res = useQuery({
    queryKey: ['users', q, tab, sort],
    queryFn: () => api.get<Person[]>(`/api/users${qs({ q, deleted: tab === 'deleted', private: tab === 'private', sort, limit: 500 })}`),
    placeholderData: (p) => p,
  })
  const sorts = (Object.keys(SORT_LABEL) as PeopleSort[]).filter((s) => s === timeSort || (s !== 'active' && s !== 'deleted'))
  const onTab = (t: PeopleTab) => set({ tab: t === 'all' ? null : t, ...(chosen === 'active' || chosen === 'deleted' ? { sort: null } : {}) })
  // The page scrolls in the layout's <main>; its place is kept with the history entry.
  const main = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    main.current = document.querySelector('main')
  }, [])
  useHistoryScroll('people', main, !res.isPending)
  return (
    <>
      <PageHeader title="People" subtitle="People list contains everyone with logged messages. Names are kept after an account is deleted." />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="relative max-w-sm flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-zinc-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, @username or phone" className="pl-9" />
        </div>
        <Tabs
          value={tab}
          onChange={onTab}
          options={[
            { value: 'all', label: 'Everyone' },
            { value: 'private', label: 'Private chats' },
            { value: 'deleted', label: 'Deleted accounts' },
          ]}
        />
        <div className="w-52 sm:w-44">
          <Select value={sort} onChange={(e) => setSort(e.target.value as PeopleSort)} aria-label="Sort by">
            {sorts.map((s) => (
              <option key={s} value={s}>
                {SORT_LABEL[s]}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <div className="rounded-xl bg-white ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
        {res.isPending ? (
          <Loading />
        ) : !res.data?.length ? (
          <Empty icon={tab === 'deleted' ? <Ghost className="size-8" /> : <Users className="size-8" />} title={tab === 'deleted' ? 'No deleted accounts' : tab === 'private' ? 'No private chats logged' : 'Nobody found'} />
        ) : (
          <>
            <div className="flex items-center gap-3 border-b border-zinc-100 px-4 py-2 text-xs font-medium text-zinc-500 dark:border-zinc-800">
              <SortHeader className="flex-1" label="Person" sort={sort} asc="name" onSort={setSort} />
              <SortHeader className="w-20 justify-end sm:w-24" label={tab === 'private' ? 'In private' : 'Messages'} sort={sort} desc="messages_desc" asc="messages_asc" onSort={setSort} />
              <SortHeader className="hidden w-20 justify-end sm:flex" label="Merged" sort={sort} desc="merged" onSort={setSort} />
              <SortHeader className="hidden w-32 justify-end sm:flex" label={tab === 'deleted' ? 'Deleted' : 'Last active'} sort={sort} desc={timeSort} onSort={setSort} />
            </div>
            <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {res.data.map((p) => (
                <li key={p.userId}>
                  <Link to={`/people/${p.userId}`} className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/60">
                    <Avatar id={p.userId} name={p.displayName} mediaId={p.photoMediaId} deleted={!!p.deletedAt} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium">{p.displayName}</span>
                        {p.deletedAt && <Badge tone="violet">deleted</Badge>}
                        {p.placeholder && <Badge tone="amber">from an import</Badge>}
                        {p.isBot && <Badge>bot</Badge>}
                      </div>
                      <div className="truncate text-xs text-zinc-500">{[p.username && `@${p.username}`, p.phone && `+${p.phone}`].filter(Boolean).join(' · ')}</div>
                      {/* On phones the Merged and time columns are hidden: shown here instead. */}
                      <div className="truncate text-xs text-zinc-500 sm:hidden">
                        {[
                          tab === 'deleted' ? (p.deletedAt ? `deleted ${fmtAgo(p.deletedAt)}` : null) : p.lastActiveAt ? `active ${fmtAgo(p.lastActiveAt)}` : null,
                          p.mergedCount > 0 ? `${fmtNum(p.mergedCount)} merged` : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    </div>
                    <span
                      className="w-20 shrink-0 text-right text-sm tabular-nums sm:w-24"
                      title={tab === 'private' ? 'Messages in your private chat with them, from both of you' : 'Messages they sent, in any chat'}
                    >
                      {fmtNum(p.messageCount)}
                    </span>
                    <span className="hidden w-20 shrink-0 text-right text-sm sm:block">
                      {p.mergedCount > 0 ? (
                        <span
                          className={cx('inline-flex items-center gap-1 tabular-nums', p.mergedCount > 1 && 'font-medium text-amber-600 dark:text-amber-400')}
                          title={`${p.mergedCount} other record(s) merged into this person`}
                        >
                          <Merge className="size-3.5" /> {fmtNum(p.mergedCount)}
                        </span>
                      ) : (
                        <span className="text-zinc-300 dark:text-zinc-600">–</span>
                      )}
                    </span>
                    <span className="hidden w-32 shrink-0 text-right text-xs text-zinc-500 sm:block">
                      {tab === 'deleted' ? (p.deletedAt ? fmtAgo(p.deletedAt) : '') : p.lastActiveAt ? fmtAgo(p.lastActiveAt) : ''}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </>
  )
}

/** A column header that sorts by it (clicking again flips the direction, where there are two). */
function SortHeader({
  label,
  sort,
  desc,
  asc,
  onSort,
  className,
}: {
  label: string
  sort: PeopleSort
  desc?: PeopleSort
  asc?: PeopleSort
  onSort: (s: PeopleSort) => void
  className?: string
}) {
  const active = sort === desc || sort === asc
  const next = sort === desc ? (asc ?? desc) : sort === asc ? (desc ?? asc) : (desc ?? asc)
  return (
    <button
      type="button"
      onClick={() => next && onSort(next)}
      className={cx('flex items-center gap-1 hover:text-zinc-800 dark:hover:text-zinc-200', active && 'text-zinc-800 dark:text-zinc-200', className)}
    >
      {label}
      {active && (sort === asc ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
    </button>
  )
}

/** A profile history row's photo, marked when it differs from the one the same account saw before. */
function SnapshotPhoto({ u, i }: { u: UserDetailDTO; i: number }) {
  const s = u.snapshots[i]!
  // Snapshots are newest first; the one before this is the next older one from the same account.
  const before = u.snapshots.slice(i + 1).find((o) => o.accountId === s.accountId && o.userType !== 'deleted')
  const changed = before !== undefined && before.photoMediaId !== s.photoMediaId
  const name = [s.firstName, s.lastName].filter(Boolean).join(' ') || u.identity.displayName
  if (!s.photoMediaId) return changed ? <span className="text-xs whitespace-nowrap text-zinc-500">Icon removed</span> : <span>—</span>
  return (
    <div className="flex items-center gap-2">
      <IconThumb id={u.identity.userId} name={name} mediaId={s.photoMediaId} size={28} caption={`${name} · ${fmtFull(s.observedAt)}`} />
      {changed && <span className="text-xs whitespace-nowrap text-zinc-500">Icon changed</span>}
    </div>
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
      <div className="flex flex-wrap items-center gap-4">
        <Avatar id={ident.userId} name={ident.displayName} mediaId={ident.photoMediaId} deleted={!!ident.deletedAt} size={72} />
        <div className="min-w-0 flex-1 basis-48">
          <h1 className="text-xl font-semibold break-words">{ident.displayName}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-zinc-500">
            {ident.username && <span>@{ident.username}</span>}
            {ident.phone && <span>+{ident.phone}</span>}
            <span>ID {ident.userId}</span>
            {ident.isBot && <Badge>bot</Badge>}
            {ident.placeholder && <Badge title="Created by an import that could not identify this person">from an import</Badge>}
            {ident.customName && <Badge title="A name you set">renamed</Badge>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <PersonActions person={ident} size="md" />
        </div>
      </div>
      {ident.deletedAt && (
        <div className="rounded-xl bg-violet-50 p-4 text-sm text-violet-900 ring-1 ring-violet-200 dark:bg-violet-500/10 dark:text-violet-200 dark:ring-violet-500/30">
          <div className="font-semibold">👻 This account was deleted</div>
          <div className="mt-1">
            Detected {fmtFull(ident.deletedAt)}
            {u.deletedHow === 'refresh_sweep' && ' by a periodic check (the deletion may be earlier)'}
            {u.deletedHow === 'imported' && ' from a backup'}
            {u.lastActiveAt && `. Last active ${fmtFull(u.lastActiveAt)}`}. Telegram shows this account as “Deleted Account”.{' '}
            {ident.customName ? 'The name above is a name you set.' : ident.firstName || ident.lastName ? 'The name above is the last logged name.' : 'No name was logged. Use “Set name”, or merge this account into the matching person.'}
          </div>
        </div>
      )}
      {u.possibleSuccessors.length > 0 && (
        <Card title="Possibly the same person">
          <p className="mb-3 text-sm text-zinc-500">Later accounts with the same phone number.</p>
          <div className="flex flex-wrap gap-3">
            {u.possibleSuccessors.map((s) => (
              <Link key={s.userId} to={`/people/${s.userId}`} className="flex items-center gap-2 rounded-lg px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800">
                <Avatar id={s.userId} name={s.displayName} mediaId={s.photoMediaId} size={28} /> {s.displayName}
              </Link>
            ))}
          </div>
        </Card>
      )}
      {(['private', 'groups'] as const).map((part) => {
        const list = u.chats.filter((c) => (c.kind === 'private' || c.kind === 'secret' || c.kind === 'bot') === (part === 'private'))
        return (
          <Card key={part} title={part === 'private' ? 'Private' : 'Groups'}>
            {list.length === 0 ? (
              <p className="text-sm text-zinc-500">{part === 'private' ? 'No private chat with this person.' : 'No groups or channels with this person.'}</p>
            ) : (
              <ul className="space-y-1">
                {list.map((c) => (
                  <li key={`${c.accountId}:${c.chatId}`}>
                    <Link
                      // In a group, only this person's messages.
                      to={`/chats/${c.accountId}/${c.chatId}${part === 'private' ? '' : `?sender=${u.identity.userId}`}`}
                      title={part === 'private' ? undefined : `Show only ${u.identity.displayName}’s messages in this chat`}
                      className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      <Badge>{KIND_LABEL[c.kind]}</Badge>
                      <span className="truncate">{c.title}</span>
                      <span className="ml-auto text-xs text-zinc-500">{fmtNum(c.messageCount)} messages</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )
      })}
      <PrivateChatStats userId={ident.userId} name={ident.displayName} />
      <Card title="Profile history">
        {u.snapshots.length === 0 ? (
          <p className="text-sm text-zinc-500">No history recorded.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-zinc-500">
                <tr>
                  <th className="pr-4 pb-2 font-medium">Seen</th>
                  <th className="pr-4 pb-2 font-medium">Photo</th>
                  <th className="pr-4 pb-2 font-medium">Name</th>
                  <th className="pr-4 pb-2 font-medium">Username</th>
                  <th className="pr-4 pb-2 font-medium">Phone</th>
                  <th className="pb-2 font-medium">Bio</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {u.snapshots.map((s, i) => (
                  <tr key={`${s.accountId}:${s.observedAt}`} className="align-top">
                    <td className="py-2 pr-4 whitespace-nowrap text-zinc-500">{fmtFull(s.observedAt)}</td>
                    {s.userType === 'deleted' ? (
                      <td colSpan={5} className="py-2 font-medium text-violet-700 dark:text-violet-300">
                        Account deleted
                      </td>
                    ) : (
                      <>
                        <td className="py-2 pr-4">
                          <SnapshotPhoto u={u} i={i} />
                        </td>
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
