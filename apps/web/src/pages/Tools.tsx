import type {
  DuplicateCandidateDTO,
  GroupToPrivateDTO,
  GroupToPrivateResultDTO,
  MediaRepairDTO,
  NameRecoveryDTO,
  OrphanMediaDeleteDTO,
  OrphanMediaDTO,
  OrphanMediaItemDTO,
  PersonSummaryDTO,
} from '@safetygram/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeftRight, ArrowRight, Check, Ghost, HardDrive, ImageOff, Merge, MessageCircle, RefreshCw, Trash2, UserCheck, Users, Wrench, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { Avatar, Badge, Button, Card, cx, Empty, ErrorBox, Loading, Modal, PageHeader, Tabs } from '../components/ui'
import { api } from '../lib/api'
import { fmtAgo, fmtBytes, fmtFull, fmtNum } from '../lib/format'

export function ToolsPage() {
  return (
    <>
      <PageHeader
        title="Tools"
        subtitle="Clean-up tools for people, chats and media: name deleted accounts, merge duplicate people, fix imported chats, repair media and free disk space."
      />
      <div className="space-y-6">
        <DeletedNames />
        <Duplicates />
        <GroupsToPrivate />
        <RepairMedia />
        <UnusedMedia />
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

// ------------------------------------------------------ groups to private

function GroupsToPrivate() {
  const check = useMutation({ mutationFn: () => api.get<GroupToPrivateDTO[]>('/api/tools/groups-to-private') })
  const found = check.data
  return (
    <Card
      title="Find private chats imported as groups"
      actions={
        <Button size="sm" variant={found ? 'ghost' : 'secondary'} busy={check.isPending} onClick={() => check.mutate()}>
          {found ? <RefreshCw className="size-3.5" /> : <Users className="size-4" />} {found ? 'Check again' : 'Check'}
        </Button>
      }
    >
      <p className="mb-3 text-sm text-zinc-500">
        Finds groups from HTML imports that have no Telegram group ID, where the only people are you and one other person who sent at least a few
        messages. Similar names count as one person. Converting makes the group a private chat with that person and merges their other records into
        them. Groups you keep are not suggested again.
      </p>
      <ErrorBox error={check.error} />
      {found &&
        (!found.length ? (
          <Empty icon={<Check className="size-8" />} title="Nothing to convert">
            No imported groups with only you and one other person.
          </Empty>
        ) : (
          <ul className="-mx-2 divide-y divide-zinc-100 dark:divide-zinc-800">
            {found.map((g) => (
              <GroupToPrivateRow key={`${g.accountId}:${g.chatId}`} g={g} />
            ))}
          </ul>
        ))}
    </Card>
  )
}

function GroupToPrivateRow({ g }: { g: GroupToPrivateDTO }) {
  const qc = useQueryClient()
  const convert = useMutation({
    mutationFn: () => api.post<GroupToPrivateResultDTO>('/api/tools/groups-to-private', { accountId: g.accountId, chatId: g.chatId }),
    onSuccess: () => qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'tools' }),
  })
  const keep = useMutation({ mutationFn: () => api.post('/api/tools/groups-to-private/keep', { accountId: g.accountId, chatId: g.chatId }) })
  const done = convert.data
  const kept = keep.isSuccess
  return (
    <li className={cx('px-2 py-2.5 transition-colors', done && 'bg-emerald-50 dark:bg-emerald-950/40')}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Link to={`/chats/${g.accountId}/${g.chatId}`} className="w-full min-w-0 rounded-lg p-1.5 hover:bg-zinc-50 sm:w-64 dark:hover:bg-zinc-800/60">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium">{g.title ?? 'Untitled group'}</span>
            <Badge>group</Badge>
          </div>
          <div className="truncate text-xs text-zinc-500">
            {[`${fmtNum(g.messageCount)} messages`, `${fmtNum(g.ownMessages)} from you`, g.lastMessageAt && `last ${fmtAgo(g.lastMessageAt * 1000)}`]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </Link>
        <ArrowRight className="hidden size-4 shrink-0 text-zinc-400 sm:block" />
        <PersonChip p={g.peer} className="w-full sm:w-64" />
        <div className="ml-auto flex items-center gap-2">
          {done ? (
            <Link
              to={`/chats/${done.accountId}/${done.chatId}`}
              className="flex h-8 items-center gap-1.5 px-2 text-sm font-medium text-emerald-700 hover:underline dark:text-emerald-400"
            >
              <Check className="size-4" /> Open the private chat
            </Link>
          ) : kept ? (
            <span className="flex h-8 items-center gap-1.5 px-2 text-sm font-medium text-zinc-500">
              <Check className="size-4" /> Kept as a group
            </span>
          ) : (
            <>
              <Button
                size="sm"
                variant="primary"
                busy={convert.isPending}
                disabled={keep.isPending}
                onClick={() => convert.mutate()}
                title="Make this group a private chat"
              >
                <MessageCircle className="size-3.5" /> Make private chat
              </Button>
              <Button size="sm" variant="ghost" busy={keep.isPending} disabled={convert.isPending} onClick={() => keep.mutate()} title="Stop suggesting this group">
                <X className="size-3.5" /> Keep as group
              </Button>
            </>
          )}
        </div>
      </div>
      {(g.alsoAs.length > 0 || g.privateChatId !== null) && (
        <div className="mt-1 flex flex-wrap gap-1.5 pl-1.5">
          {g.alsoAs.map((p) => (
            <Badge key={p.userId} tone="zinc" title={`${fmtNum(p.messageCount)} messages. Merged into the other person.`}>
              Also as: {p.displayName}
            </Badge>
          ))}
          {g.privateChatId !== null && <Badge tone="blue">Joins the existing private chat</Badge>}
        </div>
      )}
      <ErrorBox error={convert.error ?? keep.error} />
    </li>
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
        Finds saved photos and files that are not shown in their messages, for example after merging two copies of a chat. No re-import is needed.
      </p>
      <ErrorBox error={check.error ?? repair.error} />
      {found && (
        <ul className="space-y-1 text-sm">
          <li>{fmtNum(found.relinked)} attachment(s) with the file saved on another copy of the same message</li>
          <li>{fmtNum(found.found)} file(s) in the media folder not marked as saved</li>
          {found.missing > 0 && (
            <li className="text-amber-600 dark:text-amber-400">
              {fmtNum(found.missing)} file(s) marked as saved but missing from the media folder. Re-import the backup to restore them.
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

// ----------------------------------------------------------- unused media

type OrphanGroup = 'rows' | 'stray' | 'partial'

const ORPHAN_LABEL: Record<OrphanGroup, string> = {
  rows: 'Unused records',
  stray: 'Files without a record',
  partial: 'Unfinished copies',
}

function UnusedMedia() {
  const [confirming, setConfirming] = useState(false)
  const [tab, setTab] = useState<OrphanGroup>('rows')
  const scan = useMutation({ mutationFn: () => api.get<OrphanMediaDTO>('/api/tools/orphan-media') })
  const remove = useMutation({
    mutationFn: () => api.post<OrphanMediaDeleteDTO>('/api/tools/orphan-media/delete', {}),
    onSuccess: () => {
      setConfirming(false)
      scan.reset()
    },
  })
  const found = scan.data
  const total = found ? found.rows.count + found.stray.count + found.partial.count : 0
  const bytes = found ? found.rows.bytes + found.stray.bytes + found.partial.bytes : 0
  const files = found ? found.stray.count + found.partial.count : 0
  const groups = found ? (['rows', 'stray', 'partial'] as const).filter((g) => found[g].count > 0) : []
  const shown = groups.includes(tab) ? tab : groups[0]
  return (
    <Card
      title="Find unused media"
      actions={
        <div className="flex items-center gap-2">
          {found && total > 0 && (
            <Button variant="danger" size="sm" onClick={() => setConfirming(true)}>
              <Trash2 className="size-4" /> Delete these
            </Button>
          )}
          <Button size="sm" variant={found ? 'ghost' : 'secondary'} busy={scan.isPending} onClick={() => (remove.reset(), scan.mutate())}>
            {found ? <RefreshCw className="size-3.5" /> : <HardDrive className="size-4" />} {found ? 'Check again' : 'Check'}
          </Button>
        </div>
      }
    >
      <p className="mb-3 text-sm text-zinc-500">
        Finds unused media records and files in the media folder without a record. Files still in use are ignored. Checking a large media folder can take a
        while.
      </p>
      <ErrorBox error={scan.error ?? remove.error} />
      {remove.data && (
        <p className="text-sm text-emerald-600 dark:text-emerald-400">
          Deleted {fmtNum(remove.data.rows)} record(s) and {fmtNum(remove.data.files)} file(s), freeing {fmtBytes(remove.data.bytes)}.
        </p>
      )}
      {found && (
        <div className="space-y-3">
          <ul className="space-y-1 text-sm">
            <li>
              {fmtNum(found.rows.count)} unused media record(s). These are database entries, not files:
              <ul className="mt-1 ml-5 list-disc space-y-0.5 text-zinc-600 dark:text-zinc-400">
                <li>
                  {fmtNum(found.rows.count - found.rows.shared - found.rows.noFile)} have their own file on disk: {fmtNum(found.rows.files)} file(s),{' '}
                  {fmtBytes(found.rows.bytes)}, freed when deleted
                </li>
                {found.rows.shared > 0 && (
                  <li>{fmtNum(found.rows.shared)} are duplicate records of a file that is in use. Only the record is deleted.</li>
                )}
                {found.rows.noFile > 0 && <li>{fmtNum(found.rows.noFile)} have no file (never downloaded). Deleting them frees no disk space.</li>}
              </ul>
            </li>
            <li>
              {fmtNum(found.stray.count)} file(s) in the media folder without a record{found.stray.count > 0 && ` (${fmtBytes(found.stray.bytes)})`}
            </li>
            {found.partial.count > 0 && (
              <li>
                {fmtNum(found.partial.count)} unfinished cop{found.partial.count === 1 ? 'y' : 'ies'} from interrupted saves ({fmtBytes(found.partial.bytes)})
              </li>
            )}
            {found.inProgress > 0 && (
              <li className="text-zinc-500">{fmtNum(found.inProgress)} unused record(s) still downloading are ignored.</li>
            )}
            {total === 0 ? (
              <li className="text-emerald-600 dark:text-emerald-400">No unused media.</li>
            ) : (
              <li className="font-medium">Deleting frees {fmtBytes(bytes)}.</li>
            )}
          </ul>
          {shown && (
            <>
              {groups.length > 1 && (
                <Tabs value={shown} onChange={setTab} options={groups.map((g) => ({ value: g, label: `${ORPHAN_LABEL[g]} (${fmtNum(found[g].count)})` }))} />
              )}
              <OrphanSample items={found[shown].sample} more={found[shown].count - found[shown].sample.length} />
            </>
          )}
        </div>
      )}
      <Modal open={confirming} onClose={() => setConfirming(false)} title="Delete unused media?">
        <div className="space-y-4 text-sm">
          {found && (
            <p>
              {[found.rows.count > 0 && `${fmtNum(found.rows.count)} unused media record(s)`, files > 0 && `${fmtNum(files)} file(s) without a record`]
                .filter(Boolean)
                .join(' and ')}{' '}
              will be deleted, freeing about {fmtBytes(bytes)}.
            </p>
          )}
          <p className="text-zinc-500">This can't be undone. Each item is checked again before deleting, and items now in use are kept.</p>
          <ErrorBox error={remove.error} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="danger" busy={remove.isPending} onClick={() => remove.mutate()}>
              <Trash2 className="size-4" /> Delete
            </Button>
          </div>
        </div>
      </Modal>
    </Card>
  )
}

function OrphanSample({ items, more }: { items: OrphanMediaItemDTO[]; more: number }) {
  return (
    <div>
      <ul className="-mx-2 divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
        {items.map((it) => (
          <li key={`${it.kind}:${it.mediaId ?? it.name}`} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-2 py-1.5">
            <span className="min-w-0 flex-1 truncate font-mono text-xs" title={it.name}>
              {it.name}
            </span>
            {it.mediaKind && <Badge>{it.mediaKind.replace('_', ' ')}</Badge>}
            {it.mime && <span className="text-xs text-zinc-500">{it.mime}</span>}
            {it.file === 'shared' && <Badge title="A record in use has the same file. The file is kept.">file kept</Badge>}
            {it.file === 'none' && <Badge title="Never downloaded. No disk space to free.">no file</Badge>}
            <span className={cx('w-16 text-right text-xs tabular-nums', it.hasFile ? 'text-zinc-700 dark:text-zinc-300' : 'text-zinc-400')}>
              {it.hasFile && it.size !== null ? fmtBytes(it.size) : '—'}
            </span>
            <span className="w-28 text-right text-xs text-zinc-500" title={it.seenAt ? fmtFull(it.seenAt) : undefined}>
              {it.seenAt ? fmtAgo(it.seenAt) : '—'}
            </span>
          </li>
        ))}
      </ul>
      {more > 0 && <p className="mt-1 text-xs text-zinc-500">and {fmtNum(more)} more</p>}
    </div>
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
        Deleted accounts that show only an ID but have a logged name from before deletion. Using the old name shows it again. The accounts stay marked as
        deleted.
      </p>
      <ErrorBox error={res.error ?? restore.error} />
      {restore.data && <p className="mb-3 text-sm text-emerald-600 dark:text-emerald-400">Named {fmtNum(restore.data.restored)} deleted account(s).</p>}
      {res.isPending ? (
        <Loading />
      ) : !list.length ? (
        <Empty icon={<Ghost className="size-8" />} title="Nothing to show">
          No unmatched deleted account records.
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

const EVIDENCE_LABEL: Record<string, string> = { username: 'Same username', phone: 'Same phone', messages: 'Same messages', name: 'Same name', chat: 'Chat named' }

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
        Finds people recorded more than once, such as an import placeholder and the real account, or a deleted account and its replacement. Merging
        combines their messages, chats and name history. Only deleted accounts and import placeholders can be merged into another person.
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
  // A row that is done stays put for a moment, then collapses before it leaves
  // the list, so the rows below don't jump up under the pointer.
  const [done, setDone] = useState<'merged' | 'dismissed' | null>(null)
  const [collapsing, setCollapsing] = useState(false)
  const leave = (how: 'merged' | 'dismissed', remove: () => void) => {
    setDone(how)
    setTimeout(() => setCollapsing(true), 600)
    setTimeout(remove, 600 + 350)
  }
  const from = swapped ? d.into : d.from
  const into = swapped ? d.from : d.into
  const merge = useMutation({
    mutationFn: () => api.post(`/api/users/${from.userId}/merge`, { into: into.userId }),
    onSuccess: () => {
      // Finding duplicates reads the whole archive: rather than run it again
      // after every merge, drop this pair here, and point the merged-away
      // person's other suggestions at the one kept.
      leave('merged', () =>
        qc.setQueryData<DuplicateCandidateDTO[]>(['tools', 'duplicates'], (list) =>
          list
            ?.filter((x) => !(x.from.userId === from.userId && x.into.userId === into.userId) && !(x.from.userId === into.userId && x.into.userId === from.userId))
            .map((x) => (x.into.userId === from.userId ? { ...x, into } : x.from.userId === from.userId ? { ...x, from: into } : x))
            .filter((x) => x.from.userId !== x.into.userId),
        ),
      )
      return qc.invalidateQueries({ predicate: (q) => !(q.queryKey[0] === 'tools' && q.queryKey[1] === 'duplicates') })
    },
  })
  const dismiss = useMutation({
    mutationFn: () => api.post('/api/tools/duplicates/dismiss', { a: d.from.userId, b: d.into.userId }),
    onSuccess: () =>
      leave('dismissed', () =>
        qc.setQueryData<DuplicateCandidateDTO[]>(['tools', 'duplicates'], (list) =>
          list?.filter((x) => !(x.from.userId === d.from.userId && x.into.userId === d.into.userId)),
        ),
      ),
  })
  return (
    <li
      className={cx(
        'grid transition-[grid-template-rows,opacity] duration-300 ease-out',
        collapsing ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr]',
        done && 'pointer-events-none',
      )}
      aria-hidden={collapsing || undefined}
    >
      <div className={cx('min-h-0 overflow-hidden transition-colors', done === 'merged' && 'bg-emerald-50 dark:bg-emerald-950/40')}>
        <div className="px-2 py-2.5">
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
              {done ? (
                <span className="flex h-8 items-center gap-1.5 px-2 text-sm font-medium text-emerald-700 dark:text-emerald-400">
                  <Check className="size-4" /> {done === 'merged' ? `Merged into ${into.displayName}` : 'Won’t be suggested again'}
                </span>
              ) : (
                <>
                  <Button size="sm" variant="primary" busy={merge.isPending} disabled={dismiss.isPending} onClick={() => merge.mutate()} title={`Merge into ${into.displayName}`}>
                    <Merge className="size-3.5" /> Merge
                  </Button>
                  <Button size="sm" variant="ghost" busy={dismiss.isPending} disabled={merge.isPending} onClick={() => dismiss.mutate()} title="Stop suggesting these two">
                    <X className="size-3.5" /> Not the same
                  </Button>
                </>
              )}
            </div>
          </div>
          <div className="mt-1 flex flex-wrap gap-1.5 pl-1.5">
            {d.evidence.map((e) => (
              <Badge key={`${e.kind}:${e.detail}`} tone={e.kind === 'name' || e.kind === 'chat' ? 'zinc' : 'blue'}>
                {EVIDENCE_LABEL[e.kind]}: {e.detail}
              </Badge>
            ))}
          </div>
          <ErrorBox error={merge.error ?? dismiss.error} />
        </div>
      </div>
    </li>
  )
}
