import type { SearchResult } from '@safetygram/shared'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Search } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { useSearchParams } from 'react-router'
import { MessageLine } from '../components/Message'
import { Button, Empty, ErrorBox, Input, Loading, PageHeader, Select } from '../components/ui'
import { api, qs } from '../lib/api'
import { useAppState } from '../lib/state'

const toSec = (d: string, end = false) => (d ? Math.floor(new Date(`${d}T${end ? '23:59:59' : '00:00:00'}`).getTime() / 1000) : undefined)

export function SearchPage() {
  const { accountId } = useAppState()
  const [sp, setSp] = useSearchParams()
  const q = sp.get('q') ?? ''
  const kind = sp.get('kind') ?? ''
  const deleted = sp.get('deleted') === '1'
  const from = sp.get('from') ?? ''
  const to = sp.get('to') ?? ''
  const chat = sp.get('chat') ?? ''
  const [draft, setDraft] = useState(q)

  const enabled = q.trim().length > 0 || deleted || !!kind
  const res = useInfiniteQuery({
    queryKey: ['search', accountId, q, kind, deleted, from, to, chat],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.get<SearchResult>(
        `/api/search${qs({ q, account: accountId, kind, deleted, from: toSec(from), to: toSec(to, true), chat: chat || undefined, cursor: pageParam, limit: 50 })}`,
      ),
    getNextPageParam: (last) => last.next ?? undefined,
  })

  const set = (patch: Record<string, string>) => {
    const next = new URLSearchParams(sp)
    for (const [k, v] of Object.entries(patch)) v ? next.set(k, v) : next.delete(k)
    setSp(next, { replace: true })
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    set({ q: draft.trim() })
  }
  const hits = res.data?.pages.flatMap((p) => p.hits) ?? []

  return (
    <>
      <PageHeader title="Search" subtitle="Searches every logged message, including deleted messages and text that was later edited away." />
      <form onSubmit={submit} className="space-y-3">
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-zinc-400" />
            <Input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Words, names, links…" className="pl-9" />
          </div>
          <Button type="submit" variant="primary">
            Search
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {/* Fields are full width; these boxes size them. */}
          <div className="w-40">
            <Select value={kind} onChange={(e) => set({ kind: e.target.value })}>
              <option value="">Any type</option>
              <option value="text">Text</option>
              <option value="photo">Photos</option>
              <option value="video">Videos</option>
              <option value="voice">Voice</option>
              <option value="document">Files</option>
              <option value="sticker">Stickers</option>
              <option value="location">Locations</option>
            </Select>
          </div>
          <div className="w-44">
            <Input type="date" value={from} onChange={(e) => set({ from: e.target.value })} aria-label="From date" />
          </div>
          <span className="text-zinc-400">–</span>
          <div className="w-44">
            <Input type="date" value={to} onChange={(e) => set({ to: e.target.value })} aria-label="To date" />
          </div>
          <label className="ml-1 flex items-center gap-2">
            <input type="checkbox" checked={deleted} onChange={(e) => set({ deleted: e.target.checked ? '1' : '' })} />
            Deleted only
          </label>
          {chat && (
            <Button size="sm" variant="ghost" onClick={() => set({ chat: '' })}>
              In one chat ✕
            </Button>
          )}
        </div>
      </form>
      <div className="mt-6 rounded-xl bg-white ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
        {!enabled ? (
          <Empty icon={<Search className="size-8" />} title="Type something to search">
            Matching ignores accents and case, and finds parts of words. Words of 3 letters or more search fastest.
          </Empty>
        ) : res.isPending ? (
          <Loading />
        ) : res.error ? (
          <div className="p-4">
            <ErrorBox error={res.error} />
          </div>
        ) : hits.length === 0 ? (
          <Empty title="No matches" />
        ) : (
          <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {hits.map((h) => (
              <MessageLine key={h.message.rowid} msg={h.message} chatTitle={h.chatTitle} snippet={h.snippet} />
            ))}
            {res.hasNextPage && (
              <div className="flex justify-center p-3">
                <Button busy={res.isFetchingNextPage} onClick={() => void res.fetchNextPage()}>
                  Load more
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </>
  )
}
