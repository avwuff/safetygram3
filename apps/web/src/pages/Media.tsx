import type { ChatDTO, MediaBrowseDTO, MediaBrowseItem, MediaDTO, MediaType } from '@safetygram/shared'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { CalendarDays, ChevronLeft, ChevronRight, Download, Film, Image as ImageIcon, MessagesSquare, Play, X } from 'lucide-react'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link, useSearchParams } from 'react-router'
import { downloadUrl } from '../components/MediaViewer'
import { Badge, Button, cx, Empty, ErrorBox, Loading, PageHeader, Spinner, Switch, Tabs } from '../components/ui'
import { api, qs } from '../lib/api'
import { fmtFull } from '../lib/format'
import { useAppState } from '../lib/state'

const TYPES: { value: MediaType; label: string }[] = [
  { value: 'photo', label: 'Photos' },
  { value: 'video', label: 'Videos' },
  { value: 'gif', label: 'GIFs' },
]

type Page = MediaBrowseDTO & { dir: 'before' | 'after' }
type Param = { before?: string; after?: string }

const cursorOf = (i: MediaBrowseItem) => `${i.message.date}:${i.message.rowid}`

/** Local midnight of a day, in unix seconds. */
const dayStart = (d: Date) => Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000)
const dayKey = (unixSec: number) => {
  const d = new Date(unixSec * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const parseDay = (key: string) => {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y!, m! - 1, d!)
}

/** "Today", "Yesterday", "Monday" (this week), "Tue 15 Jul", "Tue 15 Jul 2025". */
function dayLabel(key: string, now: Date): string {
  const d = parseDay(key)
  const days = Math.round((dayStart(now) - dayStart(d)) / 86400)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days > 1 && days < 7) return d.toLocaleDateString(undefined, { weekday: 'long' })
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' })
}

/** "July", or "July 2025" in another year. */
function monthLabel(key: string, now: Date): string {
  const d = parseDay(key)
  return d.toLocaleDateString(undefined, { month: 'long', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' })
}

/** The nearest ancestor that scrolls (the app's main pane). */
function scroller(el: HTMLElement | null): HTMLElement {
  for (let e = el?.parentElement; e; e = e.parentElement) {
    const o = getComputedStyle(e).overflowY
    if (o === 'auto' || o === 'scroll') return e
  }
  return document.scrollingElement as HTMLElement
}

export function MediaPage() {
  const { accountId } = useAppState()
  const [params, setParams] = useSearchParams()
  const types = (params.get('types') ?? 'photo,video,gif').split(',').filter((t): t is MediaType => TYPES.some((x) => x.value === t))
  const privateOnly = params.get('chats') === 'private'
  const mine = params.get('mine') !== '0'
  const day = params.get('day')
  // One chat only ("account:chat"), from the chat's Media button.
  const chatParam = /^(\d+):(-?\d+)$/.exec(params.get('chat') ?? '')
  const chat = chatParam ? { accountId: Number(chatParam[1]), chatId: Number(chatParam[2]) } : null
  const chatInfo = useQuery({
    queryKey: ['chat', chat?.accountId, chat?.chatId],
    queryFn: () => api.get<ChatDTO>(`/api/chats/${chat!.accountId}/${chat!.chatId}`),
    enabled: !!chat,
  })
  const set = (k: string, v: string | null) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p)
        if (v === null) n.delete(k)
        else n.set(k, v)
        return n
      },
      { replace: true },
    )
  const toggleType = (t: MediaType) => {
    const next = types.includes(t) ? types.filter((x) => x !== t) : [...types, t]
    set('types', next.length === 3 ? null : next.join(','))
  }

  // Jumping to a day starts the list at the end of that day; scrolling up then reads newer ones.
  const jumpBefore = day ? `${dayStart(parseDay(day)) + 86400}:0` : undefined
  const res = useInfiniteQuery({
    queryKey: ['media-browse', chat ? `${chat.accountId}:${chat.chatId}` : accountId, types.join(','), privateOnly, mine, day],
    initialPageParam: { before: jumpBefore } as Param,
    queryFn: async ({ pageParam }): Promise<Page> => ({
      ...(await api.get<MediaBrowseDTO>(
        `/api/media${qs({ account: chat ? chat.accountId : accountId, chat: chat?.chatId, types: types.join(','), private: privateOnly && !chat ? 1 : undefined, mine: mine ? undefined : 0, before: pageParam.before, after: pageParam.after })}`,
      )),
      dir: pageParam.after ? 'after' : 'before',
    }),
    getNextPageParam: (last) => {
      const end = last.items.at(-1)
      if (last.dir === 'after') return undefined
      return last.more && end ? { before: cursorOf(end) } : undefined
    },
    getPreviousPageParam: (first) => {
      if (!day) return undefined
      if (first.dir === 'after' && !first.more) return undefined
      const top = first.items[0]
      if (top) return { after: cursorOf(top) }
      // Nothing on or before the day: start from the day itself and read newer.
      return first.dir === 'before' ? { after: `${dayStart(parseDay(day)) - 1}:${Number.MAX_SAFE_INTEGER}` } : undefined
    },
  })

  const items = useMemo(() => res.data?.pages.flatMap((p) => p.items) ?? [], [res.data])
  const [open, setOpen] = useState<number | null>(null)

  // Keep the view still when newer items are added above it.
  const rootRef = useRef<HTMLDivElement>(null)
  const fromBottom = useRef<number | null>(null)
  const { fetchPreviousPage, fetchNextPage, hasNextPage, hasPreviousPage, isFetchingNextPage, isFetchingPreviousPage } = res
  const loadNewer = useCallback(() => {
    const s = scroller(rootRef.current)
    fromBottom.current = s.scrollHeight - s.scrollTop
    void fetchPreviousPage()
  }, [fetchPreviousPage])
  useLayoutEffect(() => {
    if (fromBottom.current === null || isFetchingPreviousPage) return
    const s = scroller(rootRef.current)
    s.scrollTop = s.scrollHeight - fromBottom.current
    fromBottom.current = null
  }, [items, isFetchingPreviousPage])

  // A new day or new filters start at the top of the page.
  useLayoutEffect(() => {
    scroller(rootRef.current).scrollTop = 0
  }, [day, types.join(','), privateOnly, mine, params.get('chat')])

  const now = new Date()
  const groups = useMemo(() => {
    const out: { key: string; start: number; items: MediaBrowseItem[] }[] = []
    items.forEach((it, i) => {
      const k = dayKey(it.message.date)
      if (out.at(-1)?.key === k) out.at(-1)!.items.push(it)
      else out.push({ key: k, start: i, items: [it] })
    })
    return out
  }, [items])

  const dateInput = useRef<HTMLInputElement>(null)
  const pickDay = () => {
    const el = dateInput.current
    if (!el) return
    if (typeof el.showPicker === 'function') el.showPicker()
    else el.focus()
  }

  return (
    <div ref={rootRef} style={{ overflowAnchor: 'none' }}>
      <PageHeader
        title="Media"
        subtitle={chat ? "Saved photos, videos and GIFs from this chat, newest first." : "Saved photos, videos and GIFs from all chats, newest first."}
        actions={
          <div className="flex items-center gap-2">
            {day && (
              <Button onClick={() => set('day', null)} title="Back to the newest">
                Newest
              </Button>
            )}
            <span className="relative">
              <Button onClick={pickDay} title="Go to a day">
                <CalendarDays className="size-4" /> {day ? parseDay(day).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'Go to a day'}
              </Button>
              <input
                ref={dateInput}
                type="date"
                aria-label="Go to a day"
                max={dayKey(Date.now() / 1000)}
                value={day ?? ''}
                onChange={(e) => set('day', e.target.value || null)}
                className="pointer-events-none absolute inset-0 opacity-0"
                tabIndex={-1}
              />
            </span>
          </div>
        }
      />
      <div className="mb-5 flex flex-wrap items-center gap-x-5 gap-y-3">
        <div className="flex gap-1.5" role="group" aria-label="Types">
          {TYPES.map((t) => {
            const on = types.includes(t.value)
            return (
              <button
                key={t.value}
                type="button"
                aria-pressed={on}
                onClick={() => toggleType(t.value)}
                className={cx(
                  'm-chip rounded-full px-3 py-1 text-sm font-medium ring-1 transition-colors',
                  on
                    ? 'm-chip-on bg-brand-600 text-white ring-brand-600'
                    : 'bg-white text-zinc-600 ring-zinc-300 hover:text-zinc-900 dark:bg-zinc-900 dark:text-zinc-400 dark:ring-zinc-700 dark:hover:text-zinc-100',
                )}
              >
                {t.label}
              </button>
            )
          })}
        </div>
        {chat ? (
          <span className="m-chip m-chip-on inline-flex max-w-xs items-center gap-1.5 rounded-full bg-brand-600 py-1 pr-1.5 pl-3 text-sm font-medium text-white ring-1 ring-brand-600">
            <Link to={`/chats/${chat.accountId}/${chat.chatId}`} className="truncate hover:underline" title="Open the chat">
              {chatInfo.data?.title ?? 'This chat'}
            </Link>
            <button type="button" onClick={() => set('chat', null)} className="rounded-full p-0.5 hover:bg-black/15" title="Show all chats" aria-label="Show all chats">
              <X className="size-3.5" />
            </button>
          </span>
        ) : (
          <Tabs
            value={privateOnly ? 'private' : 'all'}
            onChange={(v) => set('chats', v === 'private' ? 'private' : null)}
            options={[
              { value: 'all', label: 'All chats' },
              { value: 'private', label: 'Private chats' },
            ]}
          />
        )}
        <Switch checked={mine} onChange={(v) => set('mine', v ? null : '0')} label="Media I sent" />
      </div>

      {res.isPending ? (
        <Loading />
      ) : res.error ? (
        <ErrorBox error={res.error} />
      ) : types.length === 0 ? (
        <Empty icon={<ImageIcon className="size-8" />} title="Pick photos, videos or GIFs to show" />
      ) : items.length === 0 ? (
        <Empty icon={<ImageIcon className="size-8" />} title={chat || day || !mine || privateOnly || types.length < 3 ? 'No media matches the filters' : 'No saved media'} />
      ) : (
        <>
          {hasPreviousPage && <Sentinel onSeen={loadNewer} busy={isFetchingPreviousPage} label="Newer" />}
          {groups.map((g, gi) => {
            const month = g.key.slice(0, 7)
            const newMonth = (gi === 0 || groups[gi - 1]!.key.slice(0, 7) !== month) && month !== dayKey(now.getTime() / 1000).slice(0, 7)
            return (
              <Fragment key={g.key}>
                {newMonth && <h2 className="m-title mt-8 mb-1 text-xl font-semibold tracking-tight first:mt-0">{monthLabel(g.key, now)}</h2>}
                <section className="mb-5">
                  <h3 className="m-day-head sticky top-0 z-10 -mx-1 mb-2 flex items-baseline gap-2 bg-zinc-50/90 px-1 py-1.5 text-sm font-medium backdrop-blur dark:bg-zinc-950/90">
                    {dayLabel(g.key, now)}
                    <span className="text-xs font-normal text-zinc-500">{g.items.length}</span>
                  </h3>
                  <div className="grid grid-cols-3 gap-1 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                    {g.items.map((it, i) => (
                      <Tile key={it.message.rowid} item={it} onOpen={() => setOpen(g.start + i)} />
                    ))}
                  </div>
                </section>
              </Fragment>
            )
          })}
          {hasNextPage ? (
            <Sentinel onSeen={() => void fetchNextPage()} busy={isFetchingNextPage} label="Older" />
          ) : (
            <p className="py-6 text-center text-xs text-zinc-500">That’s the oldest saved media.</p>
          )}
        </>
      )}
      {open !== null && items[open] && (
        <Viewer
          items={items}
          at={open}
          onMove={(i) => {
            setOpen(i)
            // Read further while stepping through.
            if (i >= items.length - 3 && hasNextPage && !isFetchingNextPage) void fetchNextPage()
          }}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  )
}

/** Loads more when it scrolls into view. */
function Sentinel({ onSeen, busy, label }: { onSeen: () => void; busy: boolean; label: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const cb = useRef(onSeen)
  cb.current = onSeen
  useEffect(() => {
    if (busy || !ref.current) return
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && cb.current(), { rootMargin: '800px 0px' })
    io.observe(ref.current)
    return () => io.disconnect()
  }, [busy])
  return (
    <div ref={ref} className="flex h-12 items-center justify-center text-xs text-zinc-500">
      {busy ? <Spinner /> : <span className="sr-only">{label}</span>}
    </div>
  )
}

const mainOf = (it: MediaBrowseItem) => it.message.media.find((m) => m.role === 'main')
const thumbOf = (it: MediaBrowseItem) => it.message.media.find((m) => (m.role === 'thumbnail' || m.role === 'cover') && m.url)
const isGif = (it: MediaBrowseItem) => it.message.kind === 'animation'

function fmtDuration(sec: number | null | undefined): string | null {
  if (!sec) return null
  const s = Math.round(sec)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** A still: the photo, or a video's or GIF's thumbnail (its first frame when there is none). Nothing plays. */
function Still({ main, thumb, photo, className }: { main: MediaDTO; thumb: MediaDTO | undefined; photo: boolean; className: string }) {
  const [thumbFailed, setThumbFailed] = useState(false)
  if (photo) return <img src={main.url!} alt="" loading="lazy" decoding="async" className={className} />
  // Some thumbnails are short videos rather than pictures: fall back to the paused file.
  if (thumb?.url && !thumbFailed) return <img src={thumb.url} alt="" loading="lazy" decoding="async" onError={() => setThumbFailed(true)} className={className} />
  return <LazyFrame src={main.url!} className={className} />
}

/** A paused video's first frame, loaded only near the screen. */
function LazyFrame({ src, className }: { src: string; className: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(false)
  useEffect(() => {
    if (!ref.current) return
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setNear(true), { rootMargin: '400px 0px' })
    io.observe(ref.current)
    return () => io.disconnect()
  }, [])
  return (
    <div ref={ref} className={cx(className, 'bg-zinc-800')}>
      {near && <video src={`${src}#t=0.1`} preload="metadata" muted playsInline disablePictureInPicture className="size-full object-cover" />}
    </div>
  )
}

function Tile({ item, onOpen }: { item: MediaBrowseItem; onOpen: () => void }) {
  const m = item.message
  const main = mainOf(item)
  if (!main?.url) return null
  const photo = m.kind === 'photo'
  const who = m.isOutgoing ? 'You' : (m.sender?.displayName ?? m.senderChatTitle ?? item.chatTitle)
  return (
    <button
      type="button"
      onClick={onOpen}
      title={`${who === item.chatTitle ? item.chatTitle : `${who} in ${item.chatTitle}`} · ${fmtFull(m.date * 1000)}`}
      className="group relative aspect-square overflow-hidden rounded-md bg-zinc-200 focus-visible:ring-2 focus-visible:ring-brand-600 focus-visible:outline-none dark:bg-zinc-800"
    >
      <Still main={main} thumb={thumbOf(item)} photo={photo} className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.03]" />
      {!photo && (
        <span className="pointer-events-none absolute right-1 bottom-1 flex items-center gap-1 rounded bg-black/60 px-1.5 py-0.5 text-[11px] font-medium text-white">
          {isGif(item) ? (
            'GIF'
          ) : (
            <>
              <Play className="size-3 fill-current" />
              {fmtDuration(main.duration)}
            </>
          )}
        </span>
      )}
      {m.deletedAt && (
        <span className="pointer-events-none absolute top-1 left-1 rounded bg-red-600/90 px-1.5 py-0.5 text-[11px] font-medium text-white">Deleted</span>
      )}
    </button>
  )
}

/** One item full screen. Arrow keys step through, Esc closes. Videos and GIFs play here. */
function Viewer({ items, at, onMove, onClose }: { items: MediaBrowseItem[]; at: number; onMove: (i: number) => void; onClose: () => void }) {
  const it = items[at]!
  const m = it.message
  const main = mainOf(it)!
  const prev = at > 0 ? at - 1 : null
  const next = at < items.length - 1 ? at + 1 : null
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowLeft' && prev !== null) onMove(prev)
      else if (e.key === 'ArrowRight' && next !== null) onMove(next)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [prev, next, onMove, onClose])
  useEffect(() => {
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = overflow
    }
  }, [])
  const btn = 'rounded-full p-2 text-white/80 hover:bg-white/15 hover:text-white'
  const who = m.isOutgoing ? 'You' : (m.sender?.displayName ?? m.senderChatTitle ?? null)
  return createPortal(
    <div className="fixed inset-0 z-50 flex flex-col bg-black/95" onClick={onClose} role="dialog" aria-modal="true">
      <div className="flex shrink-0 items-center gap-3 px-4 py-3 text-sm text-white/80" onClick={(e) => e.stopPropagation()}>
        {m.kind === 'photo' ? <ImageIcon className="size-4 shrink-0" /> : <Film className="size-4 shrink-0" />}
        <span className="min-w-0 truncate">
          <span className="font-medium text-white">{it.chatTitle}</span>
          {who && who !== it.chatTitle ? ` · ${who}` : ''} · {fmtFull(m.date * 1000)}
        </span>
        {m.deletedAt && <Badge tone="red">deleted</Badge>}
        <div className="ml-auto flex items-center gap-1">
          <Link to={`/chats/${m.accountId}/${m.chatId}?at=${m.date}&focus=${m.rowid}`} className={btn} title="Show in the chat">
            <MessagesSquare className="size-5" />
          </Link>
          <a href={downloadUrl(main)} className={btn} title="Download">
            <Download className="size-5" />
          </a>
          <button type="button" onClick={onClose} className={btn} title="Close (Esc)" aria-label="Close">
            <X className="size-5" />
          </button>
        </div>
      </div>
      <div className="relative flex min-h-0 flex-1 items-center justify-center px-14 pb-4">
        {m.kind === 'photo' ? (
          <img key={main.id} src={main.url!} alt="" className="max-h-full max-w-full object-contain" onClick={(e) => e.stopPropagation()} />
        ) : isGif(it) ? (
          <video key={main.id} src={main.url!} autoPlay loop muted playsInline className="max-h-full max-w-full" onClick={(e) => e.stopPropagation()} />
        ) : (
          <video
            key={main.id}
            src={main.url!}
            controls
            autoPlay
            playsInline
            poster={thumbOf(it)?.url ?? undefined}
            className="max-h-full max-w-full bg-black"
            onClick={(e) => e.stopPropagation()}
          />
        )}
        {prev !== null && (
          <button
            type="button"
            onClick={(e) => (e.stopPropagation(), onMove(prev))}
            className={cx(btn, 'absolute top-1/2 left-2 -translate-y-1/2')}
            title="Newer (←)"
            aria-label="Newer"
          >
            <ChevronLeft className="size-7" />
          </button>
        )}
        {next !== null && (
          <button
            type="button"
            onClick={(e) => (e.stopPropagation(), onMove(next))}
            className={cx(btn, 'absolute top-1/2 right-2 -translate-y-1/2')}
            title="Older (→)"
            aria-label="Older"
          >
            <ChevronRight className="size-7" />
          </button>
        )}
      </div>
      {m.text && (
        <div className="shrink-0 px-6 pb-4 text-center text-sm whitespace-pre-wrap text-white/85" onClick={(e) => e.stopPropagation()}>
          {m.text}
        </div>
      )}
    </div>,
    document.body,
  )
}
