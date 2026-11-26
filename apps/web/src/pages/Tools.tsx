import type { DuplicateCandidateDTO, MediaRepairDTO, NameRecoveryDTO, PersonSummaryDTO } from '@safetygram/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeftRight, ArrowRight, Check, Ghost, ImageOff, Merge, RefreshCw, UserCheck, Wrench, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { Avatar, Badge, Button, Card, cx, Empty, ErrorBox, Loading, PageHeader, Tabs } from '../components/ui'
import { api } from '../lib/api'
import { fmtAgo, fmtFull, fmtNum } from '../lib/format'

export function ToolsPage() {
  return (
    <>
      <PageHeader title="Tools" subtitle="Clean up people records: name deleted accounts and combine one person recorded more than once." />
      <div className="space-y-6">
        <DeletedNames />
        <Duplicates />
        <RepairMedia />
      </div>
    </>
  )
}

function PersonChip({ p, className }: { p: PersonSummaryDTO; className?: string }) {
  return (
    <Link to={`/people/${p.userId}`} className={cx('flex min-w-0 items-center gap-2.5 rounded-lg p-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/60', className)}>
      <Avatar id={p.userId} name={p.displayName} mediaId={p.photoMediaId} deleted={!!p.deletedAt} size={36} />
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{p.displayName}</span>
          {p.deletedAt && <Badge tone="violet">deleted</Badge>}
          {p.placeholder && <Badge tone="amber">from an import</Badge>}
        </div>
        <div className="truncate text-xs text-zinc-500">
          {[p.username && `@${p.username}`, `${fmtNum(p.messageCount)} messages`, p.lastActiveAt && `active ${fmtAgo(p.lastActiveAt)}`].filter(Boolean).join(' · ')}
        </div>
      </div>
    </Link>
  )
}

// ----------------------------------------------------------- repair media

function RepairMedia() {
  const qc = useQueryClient()
  const check = useMutation({ mutationFn: () => api.post<MediaRepairDTO>('/api/tools/repair-media', { dryRun: true }) })
  const repair = useMutation({
    mutationFn: () => api.post<MediaRepairDTO>('/api/tools/repair-media', {}),
    onSuccess: () => {
      check.reset()
      return qc.invalidateQueries({ queryKey: ['messages'] })
    },
  })
  const found = check.data
  const fixable = found ? found.relinked + found.found : 0
  return (
    <Card
      title="Repair media"
      actions={
        found && fixable > 0 ? (
          <Button variant="primary" size="sm" busy={repair.isPending} onClick={() => repair.mutate()}>
            <Wrench className="size-4" /> Repair {fmtNum(fixable)}
          </Button>
        ) : (
          <Button size="sm" busy={check.isPending} onClick={() => (repair.reset(), check.mutate())}>
            <ImageOff className="size-4" /> Check
          </Button>
        )
      }
    >
      <p className="mb-3 text-sm text-zinc-500">
        Finds photos and files that are saved but not shown, for example messages that, after merging two copies of a chat, showed the copy that was never
        downloaded. Nothing has to be imported again.
      </p>
      <ErrorBox error={check.error ?? repair.error} />
      {found && (
        <ul className="space-y-1 text-sm">
          <li>{fmtNum(found.relinked)} attachment(s) that another copy of the same message has the file for</li>
          <li>{fmtNum(found.found)} file(s) in the media folder not marked as saved</li>
          {found.missing > 0 && (
            <li className="text-amber-600 dark:text-amber-400">
              {fmtNum(found.missing)} file(s) marked as saved but missing from the media folder (can't be repaired here; importing the backup again restores them)
            </li>
          )}
          {fixable === 0 && <li className="text-emerald-600 dark:text-emerald-400">Nothing to repair.</li>}
        </ul>
      )}
      {repair.data && (
        <p className="text-sm text-emerald-600 dark:text-emerald-400">
          Repaired {fmtNum(repair.data.relinked + repair.data.found)} attachment(s).
        </p>
      )}
    </Card>
  )
}

// ---------------------------------------------------------- deleted names

function DeletedNames() {
  const qc = useQueryClient()
  const res = useQuery({ queryKey: ['tools', 'deleted-names'], queryFn: () => api.get<NameRecoveryDTO[]>('/api/tools/deleted-names') })
  const [skip, setSkip] = useState<Set<number>>(new Set())
  const list = res.data ?? []
  const chosen = list.filter((r) => !skip.has(r.person.userId))
  const restore = useMutation({
    mutationFn: (userIds: number[]) => api.post<{ restored: number }>('/api/tools/deleted-names', { userIds }),
    onSuccess: () => {
      setSkip(new Set())
      return qc.invalidateQueries({ predicate: (q) => !(q.queryKey[0] === 'tools' && q.queryKey[1] === 'duplicates') })
    },
  })
  const toggle = (id: number) =>
    setSkip((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  return (
    <Card
      title="Match deleted accounts to old names"
      actions={
        list.length > 0 && (
          <Button variant="primary" size="sm" busy={restore.isPending} disabled={!chosen.length} onClick={() => restore.mutate(chosen.map((r) => r.person.userId))}>
            <UserCheck className="size-4" /> Use {chosen.length === list.length ? 'all' : fmtNum(chosen.length)} old name{chosen.length === 1 ? '' : 's'}
          </Button>
        )
      }
    >
      <p className="mb-4 text-sm text-zinc-500">
        These deleted accounts show only an id, but Safetygram recorded their name before they were deleted. Using the old name shows it everywhere again;
        they stay marked as deleted.
      </p>
      <ErrorBox error={res.error ?? restore.error} />
      {restore.data && <p className="mb-3 text-sm text-emerald-600 dark:text-emerald-400">Named {fmtNum(restore.data.restored)} deleted account(s).</p>}
      {res.isPending ? (
        <Loading />
      ) : !list.length ? (
        <Empty icon={<Ghost className="size-8" />} title="Nothing to name">
          Every deleted account with a known name already shows it.
        </Empty>
      ) : (
        <ul className="-mx-2 divide-y divide-zinc-100 dark:divide-zinc-800">
          {list.map((r) => (
            <li key={r.person.userId} className="flex items-center gap-3 px-2 py-1.5">
              <input
                type="checkbox"
                className="rounded"
                checked={!skip.has(r.person.userId)}
                onChange={() => toggle(r.person.userId)}
                aria-label={`Use the name ${r.name}`}
              />
              <PersonChip p={r.person} className="w-64 shrink-0" />
              <ArrowRight className="size-4 shrink-0 text-zinc-400" />
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{r.name}</div>
                <div className="truncate text-xs text-zinc-500" title={fmtFull(r.seenAt)}>
                  last seen with this name {fmtAgo(r.seenAt)}
                  {r.otherNames.length > 0 && ` · also known as ${r.otherNames.join(', ')}`}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

// ------------------------------------------------------------- duplicates

const EVIDENCE_LABEL: Record<string, string> = { username: 'Same username', phone: 'Same phone', messages: 'Same messages', name: 'Same name' }

function Duplicates() {
  const res = useQuery({
    queryKey: ['tools', 'duplicates'],
    queryFn: () => api.get<DuplicateCandidateDTO[]>('/api/tools/duplicates'),
    // Slow on a big archive: kept as is (merges update it in place) until refreshed.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  })
  const [tab, setTab] = useState<'strong' | 'name'>('strong')
  const list = res.data ?? []
  const strong = list.filter((d) => d.strong)
  const weak = list.filter((d) => !d.strong)
  useEffect(() => {
    if (res.data && !strong.length && weak.length) setTab('name')
  }, [res.data, strong.length, weak.length])
  const shown = tab === 'strong' ? strong : weak
  return (
    <Card
      title="Find people recorded more than once"
      actions={
        <div className="flex items-center gap-2">
          {list.length > 0 && (
            <Tabs
              value={tab}
              onChange={setTab}
              options={[
                { value: 'strong', label: `Likely (${strong.length})` },
                { value: 'name', label: `Same name only (${weak.length})` },
              ]}
            />
          )}
          <Button size="sm" variant="ghost" busy={res.isFetching} onClick={() => res.refetch()} title="Look for duplicates again">
            <RefreshCw className="size-3.5" />
          </Button>
        </div>
      }
    >
      <p className="mb-4 text-sm text-zinc-500">
        One person can end up as several people: a placeholder made by an import and their real account, or a deleted account and the new account they
        made. Merging combines their messages, chats and name history. Only deleted accounts and import placeholders can be merged into someone else.
      </p>
      <ErrorBox error={res.error} />
      {res.isPending ? (
        <Loading />
      ) : !shown.length ? (
        <Empty icon={<Check className="size-8" />} title={list.length ? 'Nothing here' : 'No duplicates found'}>
          {tab === 'name' ? 'No people share only a name.' : 'No people share a username, phone number or messages.'}
        </Empty>
      ) : (
        <ul className="-mx-2 divide-y divide-zinc-100 dark:divide-zinc-800">
          {shown.map((d) => (
            <DuplicateRow key={`${d.from.userId}:${d.into.userId}`} d={d} />
          ))}
        </ul>
      )}
    </Card>
  )
}

function DuplicateRow({ d }: { d: DuplicateCandidateDTO }) {
  const qc = useQueryClient()
  const [swapped, setSwapped] = useState(false)
  const from = swapped ? d.into : d.from
  const into = swapped ? d.from : d.into
  const merge = useMutation({
    mutationFn: () => api.post(`/api/users/${from.userId}/merge`, { into: into.userId }),
    onSuccess: () => {
      // Finding duplicates reads the whole archive: rather than run it again
      // after every merge, drop this pair here, and point the merged-away
      // person's other suggestions at the one kept.
      qc.setQueryData<DuplicateCandidateDTO[]>(['tools', 'duplicates'], (list) =>
        list
          ?.filter((x) => !(x.from.userId === from.userId && x.into.userId === into.userId) && !(x.from.userId === into.userId && x.into.userId === from.userId))
          .map((x) => (x.into.userId === from.userId ? { ...x, into } : x.from.userId === from.userId ? { ...x, from: into } : x))
          .filter((x) => x.from.userId !== x.into.userId),
      )
      return qc.invalidateQueries({ predicate: (q) => !(q.queryKey[0] === 'tools' && q.queryKey[1] === 'duplicates') })
    },
  })
  const dismiss = useMutation({
    mutationFn: () => api.post('/api/tools/duplicates/dismiss', { a: d.from.userId, b: d.into.userId }),
    onSuccess: () =>
      qc.setQueryData<DuplicateCandidateDTO[]>(['tools', 'duplicates'], (list) =>
        list?.filter((x) => !(x.from.userId === d.from.userId && x.into.userId === d.into.userId)),
      ),
  })
  return (
    <li className="px-2 py-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <PersonChip p={from} className="w-64" />
        <div className="flex items-center gap-1 text-zinc-400">
          <ArrowRight className="size-4" />
          {d.swappable && (
            <button type="button" onClick={() => setSwapped((s) => !s)} className="rounded p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800" title="Swap: keep the other one">
              <ArrowLeftRight className="size-3.5" />
            </button>
          )}
        </div>
        <PersonChip p={into} className="w-64" />
        <div className="ml-auto flex items-center gap-2">
          <Button size="sm" variant="primary" busy={merge.isPending} disabled={dismiss.isPending} onClick={() => merge.mutate()} title={`Merge into ${into.displayName}`}>
            <Merge className="size-3.5" /> Merge
          </Button>
          <Button size="sm" variant="ghost" busy={dismiss.isPending} disabled={merge.isPending} onClick={() => dismiss.mutate()} title="Stop suggesting these two">
            <X className="size-3.5" /> Not the same
          </Button>
        </div>
      </div>
      <div className="mt-1 flex flex-wrap gap-1.5 pl-1.5">
        {d.evidence.map((e) => (
          <Badge key={`${e.kind}:${e.detail}`} tone={e.kind === 'name' ? 'zinc' : 'blue'}>
            {EVIDENCE_LABEL[e.kind]}: {e.detail}
          </Badge>
        ))}
      </div>
      <ErrorBox error={merge.error ?? dismiss.error} />
    </li>
  )
}
