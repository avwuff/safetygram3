import {
  IMPORT_FORMAT_LABELS,
  IMPORT_FORMATS,
  type ImportCandidateDTO,
  type ImportFormat,
  type ImportJobDTO,
  type ImportState,
} from '@safetygram/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArchiveRestore, Database, FolderSearch, RefreshCw } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { Link } from 'react-router'
import { isUnresolved, PersonActions } from '../components/Consolidate'
import { Avatar, Badge, Button, Card, Empty, ErrorBox, Field, Input, Loading, Modal, PageHeader, Select, Switch } from '../components/ui'
import { api } from '../lib/api'
import { fmtAgo, fmtBytes, fmtNum } from '../lib/format'
import { useAppState } from '../lib/state'

const STATE_TONE: Record<ImportState, 'zinc' | 'blue' | 'green' | 'red' | 'amber'> = {
  pending: 'zinc',
  running: 'blue',
  done: 'green',
  failed: 'red',
  cancelled: 'amber',
  interrupted: 'amber',
}

const STATE_LABEL: Record<ImportState, string> = {
  pending: 'waiting',
  running: 'running',
  done: 'finished',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
}

function StateBadge({ state }: { state: ImportState }) {
  return <Badge tone={STATE_TONE[state]}>{STATE_LABEL[state]}</Badge>
}

/** Where to start an import from: a backup on disk, or a live MongoDB. */
type Target = { kind: 'path'; candidate: ImportCandidateDTO } | { kind: 'uri' }

function StartDialog({ target, onClose }: { target: Target | null; onClose: () => void }) {
  const { accounts, accountId } = useAppState()
  const qc = useQueryClient()
  const [account, setAccount] = useState<number | null>(null)
  const [format, setFormat] = useState<ImportFormat | ''>('')
  const [restart, setRestart] = useState(false)
  const [uri, setUri] = useState('mongodb://')
  const [database, setDatabase] = useState('safetygram')
  const chosen = account ?? accountId ?? accounts[0]?.id ?? null
  const start = useMutation({
    mutationFn: () =>
      api.post<ImportJobDTO>(
        '/api/imports',
        target?.kind === 'path'
          ? { accountId: chosen, path: target.candidate.path, format: format || undefined, restart }
          : { accountId: chosen, uri, database: database || undefined, restart },
      ),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['imports'] })
      onClose()
    },
  })
  if (!target) return null
  const submit = (e: FormEvent) => {
    e.preventDefault()
    start.mutate()
  }
  const resumable = target.kind === 'path' && target.candidate.lastJob && ['interrupted', 'cancelled', 'failed'].includes(target.candidate.lastJob.state)
  return (
    <Modal open onClose={onClose} title={target.kind === 'path' ? 'Import backup' : 'Import from MongoDB'}>
      <form onSubmit={submit} className="space-y-4">
        {target.kind === 'path' ? (
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            <span className="font-mono">{target.candidate.path}</span>
          </p>
        ) : (
          <>
            <Field label="Connection URI" hint="A running Safetygram v2 MongoDB, e.g. mongodb://user:pass@mongo:27017. Media is read from its GridFS bucket.">
              <Input value={uri} onChange={(e) => setUri(e.target.value)} required autoComplete="off" spellCheck={false} />
            </Field>
            <Field label="Database">
              <Input value={database} onChange={(e) => setDatabase(e.target.value)} />
            </Field>
          </>
        )}
        <Field label="Into account" hint="Messages are attributed to this account. Exports that name their owner must match it.">
          <Select value={chosen ?? ''} onChange={(e) => setAccount(Number(e.target.value))} required>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </Select>
        </Field>
        {target.kind === 'path' && (
          <Field label="Format" hint="Detected automatically; override only if detection is wrong.">
            <Select value={format} onChange={(e) => setFormat(e.target.value as ImportFormat | '')}>
              <option value="">{`Detected: ${IMPORT_FORMAT_LABELS[target.candidate.format]}`}</option>
              {IMPORT_FORMATS.map((f) => (
                <option key={f} value={f}>
                  {IMPORT_FORMAT_LABELS[f]}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {resumable && (
          <Switch checked={restart} onChange={setRestart} label="Start over" hint="An earlier run stopped part-way. By default it continues where it left off." />
        )}
        <p className="text-xs text-zinc-500">
          The backup is only read, never changed. Messages already logged are merged, not duplicated, so importing the same backup again is safe.
        </p>
        {start.error && <ErrorBox error={start.error} />}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={start.isPending} disabled={!chosen}>
            Start import
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function Counter({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div>
      <div className={`text-base font-semibold tabular-nums ${tone ?? ''}`}>{fmtNum(value)}</div>
      <div className="text-xs text-zinc-500">{label}</div>
    </div>
  )
}

function JobCard({ job }: { job: ImportJobDTO }) {
  const { accounts } = useAppState()
  const qc = useQueryClient()
  const [details, setDetails] = useState(false)
  const act = useMutation({
    mutationFn: (what: 'cancel' | 'resume' | 'restart') =>
      api.post(`/api/imports/${job.id}/${what === 'cancel' ? 'cancel' : 'resume'}`, what === 'restart' ? { restart: true } : {}),
    onSettled: () => qc.invalidateQueries({ queryKey: ['imports'] }),
  })
  const p = job.progress
  const c = p?.counts
  const running = job.state === 'running'
  const pct = running && p?.total ? Math.min(100, Math.round((c!.messages / p.total) * 100)) : null
  const account = accounts.find((a) => a.id === job.accountId)
  return (
    <div className="space-y-3 rounded-lg p-4 ring-1 ring-zinc-200 dark:ring-zinc-800">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{job.label ?? job.path}</span>
            <StateBadge state={job.state} />
            <Badge>{IMPORT_FORMAT_LABELS[job.format]}</Badge>
          </div>
          <div className="mt-0.5 truncate text-xs text-zinc-500">
            {job.path && <span className="font-mono">{job.path}</span>}
            {account && accounts.length > 1 && <> · into {account.label}</>}
            {job.startedAt && <> · started {fmtAgo(job.startedAt)}</>}
            {job.finishedAt && !running && <> · ended {fmtAgo(job.finishedAt)}</>}
          </div>
        </div>
        <div className="flex gap-2">
          {running && (
            <Button size="sm" variant="secondary" busy={act.isPending} onClick={() => act.mutate('cancel')}>
              Cancel
            </Button>
          )}
          {(job.state === 'interrupted' || job.state === 'cancelled' || job.state === 'failed') && (
            <>
              <Button size="sm" variant="primary" busy={act.isPending} onClick={() => act.mutate('resume')}>
                Resume
              </Button>
              <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate('restart')}>
                Start over
              </Button>
            </>
          )}
          {job.state === 'done' && (
            <Button size="sm" variant="ghost" busy={act.isPending} onClick={() => act.mutate('restart')} title="Safe: already imported messages are recognized">
              <RefreshCw className="size-3.5" /> Run again
            </Button>
          )}
        </div>
      </div>
      {p && (
        <>
          <div className="text-sm text-zinc-600 dark:text-zinc-400">
            {p.phase}
            {running && p.total ? ` · ${fmtNum(c!.messages)} of about ${fmtNum(p.total)} messages` : ''}
          </div>
          {running && (
            <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
              <div className={`h-full bg-brand-600 ${pct === null ? 'w-1/3 animate-pulse' : ''}`} style={pct === null ? undefined : { width: `${pct}%` }} />
            </div>
          )}
          <div className="grid grid-cols-3 gap-3 sm:grid-cols-6">
            <Counter label="new messages" value={c!.messagesNew} />
            <Counter label="merged" value={c!.messagesMerged} />
            <Counter label="already had" value={c!.messagesDuplicate} />
            <Counter label="deletions" value={c!.deletions} />
            <Counter label="media copied" value={c!.mediaCopied} />
            <Counter label="errors" value={c!.errors} tone={c!.errors ? 'text-red-600' : undefined} />
          </div>
          {(p.warnings.length > 0 || p.lastErrors.length > 0 || details) && (
            <button type="button" className="text-xs text-zinc-500 underline" onClick={() => setDetails(!details)}>
              {details ? 'Hide details' : `Details${p.warnings.length ? ` (${p.warnings.length} notes)` : ''}`}
            </button>
          )}
          {details && (
            <div className="space-y-2 text-xs text-zinc-600 dark:text-zinc-400">
              <div>
                {fmtNum(c!.chats)} chat records ({fmtNum(c!.chatsNew)} new chats), {fmtNum(c!.users)} identity records, {fmtNum(c!.mediaAlreadyStored)} media
                already stored, {fmtNum(c!.mediaMissing)} media not in the backup.
              </div>
              {p.warnings.map((w) => (
                <div key={w} className="text-amber-700 dark:text-amber-400">
                  {w}
                </div>
              ))}
              {p.lastErrors.map((e, i) => (
                <div key={i} className="font-mono text-red-600">
                  {e}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {job.subject && <SubjectRow accountId={job.accountId} subject={job.subject} />}
      {job.error && <ErrorBox error={new Error(job.error)} />}
    </div>
  )
}

/** After importing one personal chat: who it was with, and a chance to name or merge them. */
function SubjectRow({ accountId, subject }: { accountId: number; subject: NonNullable<ImportJobDTO['subject']> }) {
  const peer = subject.peer
  const unresolved = peer ? isUnresolved(peer) : false
  return (
    <div
      className={
        unresolved
          ? 'flex flex-wrap items-center gap-3 rounded-lg bg-violet-50 p-3 ring-1 ring-violet-200 dark:bg-violet-500/10 dark:ring-violet-500/30'
          : 'flex flex-wrap items-center gap-3'
      }
    >
      {peer && <Avatar id={peer.userId} name={peer.displayName} mediaId={peer.photoMediaId} deleted={!!peer.deletedAt} size={32} />}
      <div className="min-w-0 flex-1 text-sm">
        <Link to={`/chats/${accountId}/${subject.chatId}`} className="font-medium hover:underline">
          {subject.title}
        </Link>
        {unresolved && peer && (
          <div className="text-xs text-zinc-600 dark:text-zinc-400">
            {peer.placeholder
              ? 'The export didn’t say who this is.'
              : peer.deletedAt
                ? 'This account has been deleted, and its name isn’t known.'
                : 'Telegram gave no name for this person.'}{' '}
            Give them a name, or merge them into the person they are (for example their new account), so both chats become one.
          </div>
        )}
      </div>
      {peer && unresolved && (
        <div className="flex gap-2">
          <PersonActions person={peer} />
        </div>
      )}
    </div>
  )
}

export function ImportPage() {
  const [target, setTarget] = useState<Target | null>(null)
  const jobs = useQuery({ queryKey: ['imports'], queryFn: () => api.get<{ jobs: ImportJobDTO[]; importsDir: string }>('/api/imports') })
  const candidates = useQuery({ queryKey: ['imports', 'candidates'], queryFn: () => api.get<ImportCandidateDTO[]>('/api/imports/candidates') })
  const busy = jobs.data?.jobs.some((j) => j.state === 'running') ?? false

  return (
    <div className="space-y-6">
      <PageHeader
        title="Import"
        subtitle="Bring in Telegram Desktop exports and old Safetygram backups. Duplicates are merged with what is already logged."
        actions={
          <Button variant="secondary" onClick={() => setTarget({ kind: 'uri' })} disabled={busy}>
            <Database className="size-4" /> From MongoDB…
          </Button>
        }
      />

      <Card
        title="Backups found"
        actions={
          <Button size="sm" variant="ghost" onClick={() => void candidates.refetch()} busy={candidates.isFetching}>
            <FolderSearch className="size-3.5" /> Rescan
          </Button>
        }
      >
        {candidates.isPending ? (
          <Loading />
        ) : candidates.error ? (
          <ErrorBox error={candidates.error} />
        ) : candidates.data.length === 0 ? (
          <Empty icon={<ArchiveRestore className="size-8" />} title="No backups found">
            Copy a backup into <span className="font-mono">{jobs.data?.importsDir ?? 'the imports folder'}</span> (one folder per backup): a Telegram Desktop
            export (JSON or HTML), a Safetygram v1 folder with its .db file and thumbnails, or a mongodump of Safetygram v2.
          </Empty>
        ) : (
          <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {candidates.data.map((c) => (
              <li key={c.path} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0">
                  <div className="font-mono text-sm">{c.path}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                    <span>{IMPORT_FORMAT_LABELS[c.format]}</span>
                    {c.size !== null && <span>· {fmtBytes(c.size)}</span>}
                    {c.modifiedAt !== null && <span>· modified {fmtAgo(c.modifiedAt)}</span>}
                    {c.lastJob && <StateBadge state={c.lastJob.state} />}
                  </div>
                </div>
                <Button size="sm" variant={c.lastJob ? 'secondary' : 'primary'} disabled={busy} onClick={() => setTarget({ kind: 'path', candidate: c })}>
                  {c.lastJob?.state === 'done' ? 'Import again' : c.lastJob ? 'Continue…' : 'Import…'}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Import jobs">
        {jobs.isPending ? (
          <Loading />
        ) : jobs.error ? (
          <ErrorBox error={jobs.error} />
        ) : jobs.data.jobs.length === 0 ? (
          <p className="text-sm text-zinc-500">Nothing imported yet.</p>
        ) : (
          <div className="space-y-3">
            {jobs.data.jobs.map((j) => (
              <JobCard key={j.id} job={j} />
            ))}
          </div>
        )}
      </Card>

      <StartDialog target={target} onClose={() => setTarget(null)} />
    </div>
  )
}
