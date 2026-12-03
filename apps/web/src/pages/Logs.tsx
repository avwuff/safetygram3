import type { LogEntryDTO, LogLevel, LogsDTO } from '@safetygram/shared'
import { Download, Pause, Play, ScrollText, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Badge, Button, Empty, ErrorBox, Input, PageHeader, Select, cx } from '../components/ui'
import { api, qs } from '../lib/api'

const LEVELS: LogLevel[] = ['error', 'warn', 'info', 'debug', 'trace']
const RANK: Record<LogLevel, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4 }
const TONE: Record<LogLevel, 'red' | 'amber' | 'blue' | 'zinc'> = { error: 'red', warn: 'amber', info: 'blue', debug: 'zinc', trace: 'zinc' }
const LEVEL_LABEL: Record<LogLevel, string> = { error: 'Errors', warn: 'Warnings and above', info: 'Info and above', debug: 'Debug and above', trace: 'All' }
/** Lines kept in this page; the server keeps its own (usually 5000). */
const KEEP = 10_000
const POLL_MS = 2000

const timeFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

function dataText(d: Record<string, unknown>): string {
  return Object.entries(d)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' ')
}

export function LogsPage() {
  const [entries, setEntries] = useState<LogEntryDTO[]>([])
  const [meta, setMeta] = useState<Pick<LogsDTO, 'capacity' | 'level'> | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [paused, setPaused] = useState(false)
  const [minLevel, setMinLevel] = useState<LogLevel>('debug')
  const [mod, setMod] = useState('')
  const [text, setText] = useState('')
  const [open, setOpen] = useState<number | null>(null)
  const last = useRef(0)

  useEffect(() => {
    if (paused) return
    let stop = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const r = await api.get<LogsDTO>(`/api/logs${qs({ after: last.current })}`)
        if (stop) return
        setError(null)
        setMeta({ capacity: r.capacity, level: r.level })
        if (r.latest < last.current) {
          // The server restarted: its numbering starts over.
          last.current = 0
          setEntries([])
        } else if (r.entries.length) {
          last.current = r.entries[r.entries.length - 1]!.seq
          setEntries((prev) => {
            const next = prev.concat(r.entries)
            return next.length > KEEP ? next.slice(next.length - KEEP) : next
          })
        }
      } catch (e) {
        if (!stop) setError(e)
      }
      if (!stop) timer = setTimeout(() => void poll(), POLL_MS)
    }
    void poll()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [paused])

  const mods = useMemo(() => [...new Set(entries.map((e) => e.mod ?? ''))].filter(Boolean).sort(), [entries])
  const shown = useMemo(() => {
    const needle = text.trim().toLowerCase()
    const out = entries.filter(
      (e) =>
        RANK[e.level] >= RANK[minLevel] &&
        (!mod || e.mod === mod) &&
        (!needle || e.msg.toLowerCase().includes(needle) || dataText(e.data).toLowerCase().includes(needle)),
    )
    return out.reverse()
  }, [entries, minLevel, mod, text])

  const download = () => {
    const blob = new Blob([entries.map((e) => JSON.stringify(e)).join('\n') + '\n'], { type: 'application/x-ndjson' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `safetygram-log-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  return (
    <>
      <PageHeader
        title="Logs"
        subtitle={`Server log, newest first. The server keeps the last ${meta?.capacity.toLocaleString() ?? '…'} lines in memory at ${meta?.level ?? '…'} level and above. Lines are lost when the server restarts.`}
        actions={
          <>
            <Button size="sm" onClick={() => setPaused((p) => !p)}>
              {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
              {paused ? 'Resume' : 'Pause'}
            </Button>
            <Button size="sm" onClick={download} disabled={!entries.length}>
              <Download className="size-3.5" /> Download
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEntries([])} disabled={!entries.length} title="Clear this view. The server log is not changed.">
              <Trash2 className="size-3.5" /> Clear view
            </Button>
          </>
        }
      />
      <div className="mb-3 flex flex-wrap gap-2">
        <Select value={minLevel} onChange={(e) => setMinLevel(e.target.value as LogLevel)} className="w-auto" aria-label="Level">
          {LEVELS.map((l) => (
            <option key={l} value={l}>
              {LEVEL_LABEL[l]}
            </option>
          ))}
        </Select>
        <Select value={mod} onChange={(e) => setMod(e.target.value)} className="w-auto" aria-label="Source">
          <option value="">All sources</option>
          {mods.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </Select>
        <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Filter text, e.g. chatId=123" className="min-w-48 flex-1" />
      </div>
      <ErrorBox error={error} />
      {shown.length === 0 ? (
        <Empty icon={<ScrollText className="size-8" />} title={entries.length ? 'No lines match the filters' : 'No log lines yet'} />
      ) : (
        <div className="m-card overflow-hidden rounded-xl bg-white font-mono text-xs ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
          {shown.map((e) => {
            const extra = dataText(e.data)
            const isOpen = open === e.seq
            return (
              <div
                key={e.seq}
                onClick={() => setOpen(isOpen ? null : e.seq)}
                className={cx(
                  'cursor-pointer border-b border-zinc-100 px-3 py-1.5 last:border-0 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-800/50',
                  e.level === 'error' && 'bg-red-50/60 dark:bg-red-500/5',
                  e.level === 'warn' && 'bg-amber-50/60 dark:bg-amber-500/5',
                )}
              >
                <div className="flex items-baseline gap-2">
                  <span className="shrink-0 text-zinc-400 tabular-nums">{timeFmt.format(e.time)}</span>
                  <Badge tone={TONE[e.level]}>{e.level}</Badge>
                  {e.mod && <span className="shrink-0 text-violet-600 dark:text-violet-300">{e.mod}</span>}
                  {e.account !== null && <span className="shrink-0 text-zinc-400">#{e.account}</span>}
                  <span className="min-w-0 break-words text-zinc-800 dark:text-zinc-200">{e.msg}</span>
                </div>
                {extra &&
                  (isOpen ? (
                    <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all text-zinc-500">{JSON.stringify(e.data, null, 2)}</pre>
                  ) : (
                    <div className="truncate pl-1 text-zinc-500">{extra}</div>
                  ))}
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
