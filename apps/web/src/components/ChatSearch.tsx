import type { SearchHit, SearchResult } from '@safetygram/shared'
import { useInfiniteQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronUp, List, Search, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, qs } from '../lib/api'
import { DELETED_HOW, fmtFull } from '../lib/format'
import { Badge, Button, cx, ErrorBox, Input, Spinner } from './ui'
import { Highlighted } from './Message'

/**
 * Search bar for one chat. Results are listed newest first; picking one shows
 * it in the chat and folds the list into "n of m" with arrows to step to the
 * next older or newer result.
 */
export function ChatSearch({ accountId, chatId, onGo, onClose }: { accountId: number; chatId: number; onGo: (hit: SearchHit) => void; onClose: () => void }) {
  const [draft, setDraft] = useState('')
  const [q, setQ] = useState('')
  const [deleted, setDeleted] = useState(false)
  const [current, setCurrent] = useState<number | null>(null)
  const [listOpen, setListOpen] = useState(true)

  // Search as you type (after a short pause).
  useEffect(() => {
    const t = setTimeout(() => setQ(draft.trim()), 300)
    return () => clearTimeout(t)
  }, [draft])
  useEffect(() => {
    setCurrent(null)
    setListOpen(true)
  }, [q, deleted])

  const res = useInfiniteQuery({
    queryKey: ['search', 'chat', accountId, chatId, q, deleted],
    enabled: q.length > 0 || deleted,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.get<SearchResult>(`/api/search${qs({ q, account: accountId, chat: chatId, deleted, cursor: pageParam, limit: 50 })}`),
    getNextPageParam: (last) => last.next ?? undefined,
  })
  const hits = res.data?.pages.flatMap((p) => p.hits) ?? []
  const more = res.hasNextPage

  const go = (i: number) => {
    const hit = hits[i]
    if (!hit) return
    setCurrent(i)
    setListOpen(false)
    onGo(hit)
    // Stepping towards the end of what's loaded: load the next older results.
    if (i >= hits.length - 3 && more && !res.isFetchingNextPage) void res.fetchNextPage()
  }

  const count = `${hits.length}${more ? '+' : ''}`
  return (
    <div className="border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <form
        className="flex items-center gap-2 px-3 py-2"
        onSubmit={(e) => {
          e.preventDefault()
          setQ(draft.trim())
          if (hits.length) go(current === null ? 0 : current)
        }}
      >
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-zinc-400" />
          <Input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && onClose()}
            placeholder="Search this chat"
            className="pl-8"
          />
        </div>
        <label className="flex shrink-0 items-center gap-1.5 text-xs text-zinc-500" title="Only deleted messages">
          <input type="checkbox" checked={deleted} onChange={(e) => setDeleted(e.target.checked)} className="rounded" />
          Deleted
        </label>
        {res.isFetching && <Spinner className="size-4" />}
        {(q || deleted) && res.data && (
          <span className="shrink-0 text-xs text-zinc-500 tabular-nums">{current === null ? `${count} found` : `${current + 1} of ${count}`}</span>
        )}
        <Button type="button" size="sm" variant="ghost" disabled={current === null || current + 1 >= hits.length} onClick={() => go(current! + 1)} title="Older result">
          <ChevronUp className="size-4" />
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={current === null || current === 0} onClick={() => go(current! - 1)} title="Newer result">
          <ChevronDown className="size-4" />
        </Button>
        {current !== null && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setListOpen((v) => !v)} title={listOpen ? 'Hide the results' : 'Show all results'}>
            <List className="size-4" />
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={onClose} title="Close search">
          <X className="size-4" />
        </Button>
      </form>
      <ErrorBox error={res.error} />
      {listOpen && (q || deleted) && res.data && (
        <div className="max-h-[50vh] overflow-y-auto border-t border-zinc-100 dark:border-zinc-800">
          {hits.length === 0 ? (
            <div className="px-4 py-3 text-sm text-zinc-500">No messages found.</div>
          ) : (
            <ul>
              {hits.map((h, i) => (
                <li key={h.message.rowid}>
                  <button
                    type="button"
                    onClick={() => go(i)}
                    className={cx('block w-full px-4 py-2 text-left hover:bg-zinc-50 dark:hover:bg-zinc-800/60', i === current && 'bg-brand-50 dark:bg-brand-500/15')}
                  >
                    <div className="flex items-center gap-2 text-xs text-zinc-500">
                      <span className="truncate font-medium text-zinc-700 dark:text-zinc-300">
                        {h.message.isOutgoing ? 'You' : (h.message.sender?.displayName ?? h.message.senderChatTitle ?? '')}
                      </span>
                      <span className="ml-auto shrink-0">{fmtFull(h.message.date * 1000)}</span>
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-sm">
                      {h.snippet ? <Highlighted text={h.snippet} /> : h.message.text || <span className="italic opacity-60">[{h.message.kind}]</span>}
                    </div>
                    {h.message.deletedAt && (
                      <div className="mt-1">
                        <Badge tone="red">
                          <Trash2 className="size-3" /> {DELETED_HOW[h.message.deletedHow ?? ''] ?? 'deleted'}
                        </Badge>
                      </div>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {more && (
            <div className="flex justify-center py-2">
              <Button size="sm" variant="ghost" busy={res.isFetchingNextPage} onClick={() => void res.fetchNextPage()}>
                <ChevronDown className="size-4" /> Older results
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
