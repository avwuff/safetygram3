import type { ChatDTO, ChatSenderDTO, MessageDTO, MessagePage, UserDetailDTO } from '@safetygram/shared'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDownToLine, ArrowLeft, ArrowUpToLine, CalendarDays, DownloadCloud, Filter, Images, Info, Merge, MessagesSquare, Pencil, Search, SlidersHorizontal, Trash2, UserCheck, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { ChatPolicyModal } from '../components/ChatPolicy'
import { ChatSearch } from '../components/ChatSearch'
import { OwnerModal } from '../components/OwnerModal'
import { DeleteChatModal, MergeChatModal, PersonActions, RenameChatModal, isUnresolved } from '../components/Consolidate'
import { MessageBubble } from '../components/Message'
import { Avatar, Badge, Button, cx, Empty, Input, Loading, Spinner, Tabs } from '../components/ui'
import { api, qs } from '../lib/api'
import { fmtDay, fmtFull, fmtListDate, fmtNum, KIND_LABEL } from '../lib/format'
import { useHistoryScroll, useHistoryScrollStart, useHistoryState } from '../lib/memory'
import { useAppState } from '../lib/state'

type KindFilter = 'all' | 'personal' | 'groups' | 'channels'
const KIND_PARAM: Record<KindFilter, string | undefined> = {
  all: undefined,
  personal: 'private,secret,bot',
  groups: 'basic_group,supergroup',
  channels: 'channel',
}

export function ChatsPage() {
  const params = useParams()
  const selected = params.account && params.chat ? { accountId: Number(params.account), chatId: Number(params.chat) } : null
  return (
    <div className="flex h-full">
      <div className={cx('m-chatlist w-full shrink-0 border-r border-zinc-200 bg-white md:w-80 dark:border-zinc-800 dark:bg-zinc-900', selected && 'hidden md:block')}>
        <ChatList selected={selected} />
      </div>
      <div className={cx('min-w-0 flex-1', !selected && 'hidden md:block')}>
        {selected ? (
          <ChatView key={`${selected.accountId}:${selected.chatId}`} accountId={selected.accountId} chatId={selected.chatId} />
        ) : (
          <Empty icon={<MessagesSquare className="size-10" />} title="Select a chat">
            Chat list contains all logged chats, including deleted messages.
          </Empty>
        )}
      </div>
    </div>
  )
}

function ChatList({ selected }: { selected: { accountId: number; chatId: number } | null }) {
  const { accountId, accounts } = useAppState()
  // Kept with the history entry, so Back finds the list as it was. `/chats?wiped=1` opens on the wiped chats.
  const [sp] = useSearchParams()
  const startWiped = sp.get('wiped') === '1'
  const [view, setView] = useHistoryState<{ q: string; kind: KindFilter; logged: boolean; wiped?: boolean }>('chats', {
    q: '',
    kind: 'all',
    logged: !startWiped,
    wiped: startWiped,
  })
  const { q, kind, logged } = view
  const wiped = !!view.wiped
  const setWiped = (v: boolean) => setView({ ...view, wiped: v })
  const setQ = (v: string) => setView({ ...view, q: v })
  const setKind = (v: KindFilter) => setView({ ...view, kind: v })
  const setLogged = (v: boolean) => setView({ ...view, logged: v })
  // Loaded a page at a time as the list is scrolled.
  const chats = useInfiniteQuery({
    queryKey: ['chats', accountId, q, kind, logged, wiped],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api.get<ChatDTO[]>(`/api/chats${qs({ account: accountId, q, kind: KIND_PARAM[kind], logged, wiped, limit: CHAT_PAGE, offset: pageParam })}`),
    getNextPageParam: (last, all) => (last.length < CHAT_PAGE ? undefined : all.length * CHAT_PAGE),
    placeholderData: (prev) => prev,
  })
  const parentRef = useRef<HTMLDivElement>(null)
  const list = useMemo(() => {
    // A chat that moved up between pages (a new message) would show twice.
    const seen = new Set<string>()
    return (chats.data?.pages.flat() ?? []).filter((c) => {
      const k = `${c.accountId}:${c.chatId}`
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
  }, [chats.data])
  const scrollStart = useHistoryScrollStart('chats')
  const virt = useVirtualizer({
    count: list.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 64,
    overscan: 10,
    initialOffset: scrollStart,
  })
  useHistoryScroll('chats', parentRef, list.length > 0)
  const items = virt.getVirtualItems()
  const lastShown = items[items.length - 1]?.index ?? 0
  useEffect(() => {
    if (lastShown >= list.length - 40 && chats.hasNextPage && !chats.isFetchingNextPage) void chats.fetchNextPage()
  }, [lastShown, list.length, chats])

  return (
    <div className="flex h-full flex-col">
      <div className="m-chatlist-head space-y-2 border-b border-zinc-200 p-3 dark:border-zinc-800">
        <div className="relative">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-zinc-400" />
          <Input placeholder="Filter chats" value={q} onChange={(e) => setQ(e.target.value)} className="pl-8" />
        </div>
        <div className="flex items-center justify-between gap-2">
          <Tabs
            value={kind}
            onChange={setKind}
            options={[
              { value: 'all', label: 'All' },
              { value: 'personal', label: 'People' },
              { value: 'groups', label: 'Groups' },
              { value: 'channels', label: 'Channels' },
            ]}
          />
        </div>
        <label className="flex items-center gap-2 text-xs text-zinc-500">
          <input type="checkbox" checked={logged} onChange={(e) => setLogged(e.target.checked)} className="rounded" />
          Only chats with logged messages
        </label>
        <label className="flex items-center gap-2 text-xs text-zinc-500">
          <input type="checkbox" checked={wiped} onChange={(e) => setWiped(e.target.checked)} className="rounded" />
          Only chats that were wiped on Telegram
        </label>
      </div>
      <div ref={parentRef} className="min-h-0 flex-1 overflow-y-auto">
        {chats.isPending ? (
          <Loading />
        ) : list.length === 0 ? (
          <Empty title="No chats">{wiped ? 'No wiped chats.' : logged ? 'No logged chats match this filter.' : 'No chats match this filter.'}</Empty>
        ) : (
          <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
            {items.map((v) => {
              const c = list[v.index]!
              const active = selected?.accountId === c.accountId && selected.chatId === c.chatId
              return (
                <Link
                  key={`${c.accountId}:${c.chatId}`}
                  to={`/chats/${c.accountId}/${c.chatId}`}
                  style={{ position: 'absolute', top: 0, left: 0, right: 0, height: v.size, transform: `translateY(${v.start}px)` }}
                  className={cx('m-chatrow flex items-center gap-3 px-3', active ? 'm-chatrow-on bg-brand-50 dark:bg-brand-500/15' : 'hover:bg-zinc-50 dark:hover:bg-zinc-800/60')}
                >
                  <Avatar id={c.chatId} name={c.title} mediaId={c.photoMediaId ?? c.peer?.photoMediaId} deleted={!!c.peer?.deletedAt} size={44} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className={cx('truncate text-sm font-medium', c.wipedAt && 'text-red-600 dark:text-red-400')}>{c.title}</span>
                      <span className="ml-auto shrink-0 text-xs text-zinc-500">{fmtListDate(c.lastMessageAt)}</span>
                    </div>
                    <div className="flex items-center gap-1.5 text-xs text-zinc-500">
                      <span>{fmtNum(c.messageCount)} msgs</span>
                      {c.deletedCount > 0 && (
                        <span className="inline-flex items-center gap-0.5 text-red-600 dark:text-red-400">
                          <Trash2 className="size-3" />
                          {fmtNum(c.deletedCount)}
                        </span>
                      )}
                      {c.wipedAt && <Badge tone="red">wiped</Badge>}
                      {c.policy?.mode === 'ignore' && <Badge>ignored</Badge>}
                      {accounts.length > 1 && accountId === null && <span className="ml-auto truncate">{accounts.find((a) => a.id === c.accountId)?.label}</span>}
                    </div>
                  </div>
                </Link>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

interface BackfillStatus {
  state: 'running' | 'done' | 'failed' | 'cancelled'
  fetched: number
  inserted: number
  oldestDate: number | null
  restored: number
  missing: number
  error?: string
}
type ChatDetail = ChatDTO & { backfill: BackfillStatus | null; needsOwner: boolean }
type PageParam = { before?: string; after?: string; around?: number; start?: string }

const JUMP_BUTTON = 'm-jump rounded-full bg-white p-2.5 shadow-lg ring-1 ring-zinc-200 hover:bg-zinc-50 dark:bg-zinc-800 dark:ring-zinc-700'

const PAGE = 80
const CHAT_PAGE = 200

function ChatView({ accountId, chatId }: { accountId: number; chatId: number }) {
  const [sp, setSp] = useSearchParams()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const at = sp.get('at') ? Number(sp.get('at')) : undefined
  const focus = sp.get('focus') ? Number(sp.get('focus')) : undefined
  // Only this person's messages.
  const sender = sp.get('sender') ? Number(sp.get('sender')) : undefined
  /** Change the URL's other parameters, keeping the person filter. */
  const go = (p: Record<string, string>) => setSp(sender ? { ...p, sender: String(sender) } : p, { replace: true })
  const [senderOpen, setSenderOpen] = useState(false)
  const [policyOpen, setPolicyOpen] = useState(false)
  const [jumpOpen, setJumpOpen] = useState(false)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [ownerOpen, setOwnerOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)

  const chat = useQuery({
    queryKey: ['chat', accountId, chatId],
    queryFn: () => api.get<ChatDetail>(`/api/chats/${accountId}/${chatId}`),
    refetchInterval: (q) => (q.state.data?.backfill?.state === 'running' ? 2000 : false),
  })
  const backfillRunning = chat.data?.backfill?.state === 'running'
  // A chat that was merged into another one: show that one.
  const mergedInto = chat.data && chat.data.chatId !== chatId ? chat.data.chatId : null
  useEffect(() => {
    if (mergedInto !== null) navigate(`/chats/${accountId}/${mergedInto}`, { replace: true })
  }, [mergedInto, accountId, navigate])

  const fromStart = !at && sp.get('from') === 'start'
  const mode = at ?? (fromStart ? 'start' : null)
  const pages = useInfiniteQuery({
    queryKey: ['messages', accountId, chatId, mode, sender ?? null],
    initialPageParam: (at ? { around: at } : fromStart ? { start: '1' } : {}) as PageParam,
    queryFn: ({ pageParam }) => api.get<MessagePage>(`/api/chats/${accountId}/${chatId}/messages${qs({ ...pageParam, sender, limit: PAGE })}`),
    getPreviousPageParam: (first) => (first.older ? { before: first.older } : undefined),
    getNextPageParam: (last) => (last.newer ? { after: last.newer } : undefined),
    // Pages far off screen are let go; the view stays put (see restore below).
    maxPages: 10,
  })

  useEffect(() => {
    if (backfillRunning) return
    void qc.invalidateQueries({ queryKey: ['messages', accountId, chatId] })
  }, [backfillRunning, qc, accountId, chatId])

  const messages = useMemo(() => pages.data?.pages.flatMap((p) => p.messages) ?? [], [pages.data])
  const atEnd = pages.data ? !pages.hasNextPage : false
  const atStart = pages.data ? !pages.hasPreviousPage : false

  // ---- scrolling
  // The view is kept on the message being read (the anchor) whatever is added
  // or dropped above or below it, and more is loaded while only a few screens
  // of messages are left in that direction, so loading happens out of sight.
  // At the end of the chat and scrolled to the bottom, it stays at the bottom
  // as new messages arrive.
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ rowid: number; top: number } | null>(null)
  const stick = useRef(false)
  const initialScrollDone = useRef(false)
  const [showDown, setShowDown] = useState(false)
  const [showUp, setShowUp] = useState(false)

  /** The first message not above the top of the view, and how far below the top it is. */
  const findAnchor = () => {
    const el = scroller.current
    if (!el) return null
    const items = el.querySelectorAll<HTMLElement>('[data-rowid]')
    const top = el.getBoundingClientRect().top
    let lo = 0
    let hi = items.length - 1
    let found = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (items[mid]!.getBoundingClientRect().bottom > top) {
        found = mid
        hi = mid - 1
      } else lo = mid + 1
    }
    if (found < 0) return null
    const it = items[found]!
    return { rowid: Number(it.dataset.rowid), top: it.getBoundingClientRect().top - top }
  }

  /** Put the anchor back where it was (or stay at the bottom). */
  const restore = () => {
    const el = scroller.current
    if (!el || !initialScrollDone.current) return
    if (stick.current) {
      el.scrollTop = el.scrollHeight
      return
    }
    const a = anchor.current
    const it = a ? el.querySelector<HTMLElement>(`[data-rowid="${a.rowid}"]`) : null
    if (!a || !it) return
    const delta = it.getBoundingClientRect().top - el.getBoundingClientRect().top - a.top
    if (Math.abs(delta) > 0.5) el.scrollTop += delta
  }

  /** Load more where fewer than a few screens are left. One request at a time (a second would cancel the first). */
  const fill = () => {
    const el = scroller.current
    if (!el || !initialScrollDone.current || pages.isFetching) return
    const buffer = Math.max(2000, el.clientHeight * 3)
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (el.scrollTop < buffer && pages.hasPreviousPage) void pages.fetchPreviousPage()
    else if (fromBottom < buffer && pages.hasNextPage) void pages.fetchNextPage()
  }

  const updateButtons = () => {
    const el = scroller.current
    if (!el) return
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setShowDown(fromBottom > 600 || !atEnd)
    setShowUp(el.scrollTop > 600 || !atStart)
  }

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || messages.length === 0) return
    if (!initialScrollDone.current) {
      initialScrollDone.current = true
      const target = focus ? el.querySelector(`[data-rowid="${focus}"]`) : null
      if (target) target.scrollIntoView({ block: 'center' })
      else if (at) el.querySelector('[data-near]')?.scrollIntoView({ block: 'center' })
      else if (fromStart) el.scrollTop = 0
      else el.scrollTop = el.scrollHeight
      stick.current = !target && !at && !fromStart && atEnd
      anchor.current = findAnchor()
    } else restore()
    updateButtons()
  }, [messages, at, focus])

  // After every render (so after each load), check again: keep loading until the buffer is full.
  useEffect(() => {
    fill()
  })

  // Images and the like change size as they load: keep the view where it was.
  useEffect(() => {
    const c = content.current
    if (!c) return
    const ro = new ResizeObserver(() => restore())
    ro.observe(c)
    return () => ro.disconnect()
  }, [pages.isPending])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    anchor.current = findAnchor()
    stick.current = atEnd && el.scrollHeight - el.scrollTop - el.clientHeight < 40
    updateButtons()
    fill()
  }

  /** Go to the chat's first message ('start') or its latest (null), loading that part first if it isn't loaded. */
  const jump = (to: 'start' | null) => {
    const el = scroller.current
    const loaded = to === 'start' ? atStart : atEnd
    if (el && loaded) {
      stick.current = false
      el.scrollTo({ top: to === 'start' ? 0 : el.scrollHeight, behavior: 'smooth' })
      return
    }
    initialScrollDone.current = false
    anchor.current = null
    stick.current = false
    if (mode === to && !focus) void qc.resetQueries({ queryKey: ['messages', accountId, chatId, to, sender ?? null], exact: true })
    else go(to === 'start' ? { from: 'start' } : {})
  }

  const backfill = useMutation({
    mutationFn: () => api.post<BackfillStatus>(`/api/chats/${accountId}/${chatId}/backfill`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['chat', accountId, chatId] }),
  })
  const cancelBackfill = useMutation({
    mutationFn: () => api.del(`/api/chats/${accountId}/${chatId}/backfill`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['chat', accountId, chatId] }),
  })

  const c = chat.data
  const isGroup = c ? c.kind === 'basic_group' || c.kind === 'supergroup' || c.kind === 'channel' : false
  const nearRowid = useMemo(() => {
    if (!at || messages.length === 0) return null
    return (messages.find((m) => m.date >= at) ?? messages[messages.length - 1]!).rowid
  }, [at, messages])

  return (
    <div className="flex h-full flex-col">
      <header className="m-chathead @container flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900">
        <button onClick={() => navigate('/chats')} className="rounded p-1 hover:bg-zinc-100 md:hidden dark:hover:bg-zinc-800" aria-label="Back">
          <ArrowLeft className="size-5" />
        </button>
        {c ? (
          <>
            <Link to={c.peer ? `/people/${c.peer.userId}` : `/chats/${c.accountId}/${c.chatId}/info`} title={c.peer ? 'About this person' : 'About this chat'}>
              <Avatar id={c.chatId} name={c.title} mediaId={c.photoMediaId ?? c.peer?.photoMediaId} deleted={!!c.peer?.deletedAt} size={38} />
            </Link>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <h2 className="m-chattitle truncate font-semibold">
                  <Link to={c.peer ? `/people/${c.peer.userId}` : `/chats/${c.accountId}/${c.chatId}/info`} className="hover:underline">
                    {c.title}
                  </Link>
                </h2>
                <Badge>{KIND_LABEL[c.kind]}</Badge>
                {c.customTitle && <Badge title={c.telegramTitle ? `Telegram calls it “${c.telegramTitle}”` : 'A name you set'}>renamed</Badge>}
                {c.wipedAt && (
                  <Badge tone="red" title={`Chat wiped ${fmtFull(c.wipedAt)}`}>
                    <Trash2 className="size-3" /> wiped {fmtFull(c.wipedAt)}
                  </Badge>
                )}
              </div>
              <div className="truncate text-xs text-zinc-500">
                {fmtNum(c.messageCount)} messages · {fmtNum(c.deletedCount)} deleted
                {c.peer?.username && ` · @${c.peer.username}`}
                {!c.resolved.logMessages && ' · not logging'}
                {c.backfill && (
                  <span className={cx(c.backfill.state === 'failed' && 'text-red-600')}>
                    {' '}
                    · history import {c.backfill.state}: {fmtNum(c.backfill.inserted)} new of {fmtNum(c.backfill.fetched)}
                    {c.backfill.oldestDate ? ` (back to ${fmtListDate(c.backfill.oldestDate)})` : ''}
                    {c.backfill.restored ? ` · ${fmtNum(c.backfill.restored)} no longer marked deleted` : ''}
                    {c.backfill.missing ? ` · ${fmtNum(c.backfill.missing)} missing, marked deleted` : ''}
                    {c.backfill.error ? ` — ${c.backfill.error}` : ''}
                  </span>
                )}
                {backfill.error && <span className="text-red-600"> · history import could not start: {backfill.error.message}</span>}
              </div>
            </div>
            <div className="flex w-full flex-wrap items-center justify-end gap-1 @2xl:w-auto @2xl:shrink-0">
              {c.peer && isUnresolved(c.peer) && (
                <div className="hidden items-center gap-1 sm:flex">
                  <PersonActions person={c.peer} />
                </div>
              )}
              {c.needsOwner && (
                <Button variant="ghost" size="sm" onClick={() => setOwnerOpen(true)} title="An import could not tell which messages here are yours" className="text-amber-600 dark:text-amber-400">
                  <UserCheck className="size-4" /> Which is me?
                </Button>
              )}
              {isGroup && (
                <Link to={`/chats/${c.accountId}/${c.chatId}/info`}>
                  <Button variant="ghost" size="sm" title="About this chat: names over time, members, activity">
                    <Info className="size-4" />
                  </Button>
                </Link>
              )}
              {isGroup && (
                <Button variant="ghost" size="sm" onClick={() => setRenameOpen(true)} title="Rename this chat">
                  <Pencil className="size-4" />
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => setMergeOpen(true)} title="Merge with another copy of this chat">
                <Merge className="size-4" />
              </Button>
              {isGroup && (
                <Button variant="ghost" size="sm" onClick={() => setSenderOpen((v) => !v)} title="Show only one person’s messages" className={cx(sender && 'text-brand-600')}>
                  <Filter className="size-4" />
                </Button>
              )}
              <Link to={`/media?chat=${c.accountId}:${c.chatId}`}>
                <Button variant="ghost" size="sm" title="Photos, videos and GIFs in this chat">
                  <Images className="size-4" />
                </Button>
              </Link>
              <Button variant="ghost" size="sm" onClick={() => setSearchOpen((v) => !v)} title="Search this chat">
                <Search className="size-4" />
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setJumpOpen((v) => !v)} title="Jump to date">
                <CalendarDays className="size-4" />
              </Button>
              {backfillRunning ? (
                <Button variant="ghost" size="sm" busy={cancelBackfill.isPending} onClick={() => cancelBackfill.mutate()} title="Stop importing history">
                  <Spinner className="size-4" /> Stop
                </Button>
              ) : (
                <Button variant="ghost" size="sm" busy={backfill.isPending} onClick={() => backfill.mutate()} title="Download older history from Telegram">
                  <DownloadCloud className="size-4" />
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => setPolicyOpen(true)} title="Logging and media settings for this chat">
                <SlidersHorizontal className="size-4" />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setDeleteOpen(true)}
                title="Permanently delete this chat from the archive"
                className="m-btn-delete text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-500/10"
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          </>
        ) : (
          <Spinner />
        )}
      </header>
      {(sender || senderOpen) && (
        <SenderFilter
          accountId={accountId}
          chatId={chatId}
          sender={sender}
          open={senderOpen}
          onPick={(u) => {
            initialScrollDone.current = false
            anchor.current = null
            stick.current = false
            setSenderOpen(false)
            // Stay near the message being read, if any.
            const keep: Record<string, string> = at ? { at: String(at) } : {}
            setSp(u ? { ...keep, sender: String(u) } : keep, { replace: true })
          }}
          onClose={() => setSenderOpen(false)}
        />
      )}
      {searchOpen && (
        <ChatSearch
          accountId={accountId}
          chatId={chatId}
          onClose={() => setSearchOpen(false)}
          onGo={(h) => {
            initialScrollDone.current = false
            anchor.current = null
            stick.current = false
            // The result may be someone else's: show everyone's messages around it.
            setSp({ at: String(h.message.date), focus: String(h.message.rowid) }, { replace: true })
          }}
        />
      )}
      {jumpOpen && (
        <div className="m-chatbar flex items-center gap-2 border-b border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900">
          <span className="text-sm">Jump to</span>
          <Input
            type="date"
            className="w-44"
            onChange={(e) => {
              if (!e.target.value) return
              const t = Math.floor(new Date(`${e.target.value}T00:00:00`).getTime() / 1000)
              initialScrollDone.current = false
              go({ at: String(t) })
              setJumpOpen(false)
            }}
          />
        </div>
      )}
      <div className="chat-bg relative min-h-0 flex-1">
        <div ref={scroller} onScroll={onScroll} className="h-full overflow-y-auto py-3" style={{ overflowAnchor: 'none' }}>
          <div ref={content}>
            {pages.isPending ? (
              <Loading />
            ) : messages.length === 0 ? (
              <Empty title={sender ? 'No messages from this person here' : 'No messages logged'}>
                {c && !c.resolved.logMessages ? 'Logging is off for this chat. Turn it on with the settings button above.' : 'Download older history with the download button above.'}
              </Empty>
            ) : (
              <>
                {pages.hasPreviousPage ? (
                  <div className="flex justify-center py-2">
                    <Spinner />
                  </div>
                ) : (
                  <div className="py-2 text-center text-xs text-zinc-500">{sender ? 'Their first message here' : 'Beginning of the log'}</div>
                )}
                <MessageList messages={messages} isGroup={isGroup} avatars={c?.kind === 'basic_group' || c?.kind === 'supergroup'} focus={focus} nearRowid={nearRowid} />
                {pages.hasNextPage && (
                  <div className="flex justify-center py-2">
                    <Spinner />
                  </div>
                )}
              </>
            )}
          </div>
        </div>
        <div className="absolute right-4 bottom-4 flex flex-col gap-2">
          {showUp && (
            <button onClick={() => jump('start')} className={JUMP_BUTTON} title="Go to the first message" aria-label="Go to the first message">
              <ArrowUpToLine className="size-5" />
            </button>
          )}
          {showDown && (
            <button onClick={() => jump(null)} className={JUMP_BUTTON} title="Go to the latest message" aria-label="Go to the latest message">
              <ArrowDownToLine className="size-5" />
            </button>
          )}
        </div>
      </div>
      {c && <ChatPolicyModal open={policyOpen} onClose={() => setPolicyOpen(false)} chat={c} />}
      {c && <MergeChatModal open={mergeOpen} onClose={() => setMergeOpen(false)} chat={c} />}
      {c && <OwnerModal open={ownerOpen} onClose={() => setOwnerOpen(false)} chat={c} />}
      {c && <DeleteChatModal open={deleteOpen} onClose={() => setDeleteOpen(false)} chat={c} />}
      {c && isGroup && <RenameChatModal open={renameOpen} onClose={() => setRenameOpen(false)} chat={c} />}
    </div>
  )
}

function MessageList({
  messages,
  isGroup,
  avatars,
  focus,
  nearRowid,
}: {
  messages: MessageDTO[]
  isGroup: boolean
  avatars: boolean
  focus?: number
  nearRowid: number | null
}) {
  // One section per day. Its date heading sticks to the top only while the
  // section is in view, so the next day's heading pushes it away instead of
  // piling on top of it.
  const days = useMemo(() => {
    const out: { day: string; messages: MessageDTO[] }[] = []
    for (const m of messages) {
      const day = new Date(m.date * 1000).toDateString()
      if (out[out.length - 1]?.day !== day) out.push({ day, messages: [] })
      out[out.length - 1]!.messages.push(m)
    }
    return out
  }, [messages])
  return (
    <>
      {days.map((d) => (
        <section key={d.day}>
          <div className="pointer-events-none sticky top-0 z-10 flex justify-center py-2">
            <span className="m-day pointer-events-auto rounded-full bg-black/40 px-3 py-0.5 text-xs font-medium text-white backdrop-blur">{fmtDay(d.messages[0]!.date)}</span>
          </div>
          {d.messages.map((m, i) => {
            const prev = d.messages[i - 1]
            const sameSender = prev && prev.sender?.userId === m.sender?.userId && prev.senderChatId === m.senderChatId && m.date - prev.date < 600
            return (
              <div
                key={m.rowid}
                data-rowid={m.rowid}
                data-near={m.rowid === nearRowid ? '' : undefined}
                className={cx(!sameSender && 'mt-1.5', m.rowid === focus && 'animate-pulse bg-amber-300/30')}
              >
                <MessageBubble msg={m} showSender={!sameSender} isGroup={isGroup} avatars={avatars} />
              </div>
            )
          })}
        </section>
      ))}
    </>
  )
}

/**
 * The person a group chat is filtered to, with a way to go back to everyone;
 * when `open`, a list of the chat's senders to pick from.
 */
function SenderFilter({
  accountId,
  chatId,
  sender,
  open,
  onPick,
  onClose,
}: {
  accountId: number
  chatId: number
  sender?: number
  open: boolean
  onPick: (userId: number | null) => void
  onClose: () => void
}) {
  const [q, setQ] = useState('')
  const person = useQuery({ queryKey: ['user', sender], enabled: sender !== undefined, queryFn: () => api.get<UserDetailDTO>(`/api/users/${sender}`) })
  const senders = useQuery({
    queryKey: ['chat-senders', accountId, chatId],
    enabled: open,
    queryFn: () => api.get<ChatSenderDTO[]>(`/api/chats/${accountId}/${chatId}/senders`),
  })
  const who = person.data?.identity
  const n = q.trim().toLowerCase()
  const list = (senders.data ?? []).filter((s) => !n || s.person.displayName.toLowerCase().includes(n) || s.person.username?.toLowerCase().includes(n))
  return (
    <div className="m-chatbar border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      {sender !== undefined && (
        <div className="flex items-center gap-2 px-3 py-2 text-sm">
          <Filter className="size-4 shrink-0 text-brand-600" />
          <span className="shrink-0 text-zinc-500">Only messages from</span>
          {who ? (
            <Link to={`/people/${who.userId}`} className="flex min-w-0 items-center gap-1.5 font-medium hover:underline">
              <Avatar id={who.userId} name={who.displayName} mediaId={who.photoMediaId} size={22} />
              <span className="truncate">{who.displayName}</span>
            </Link>
          ) : (
            <Spinner className="size-4" />
          )}
          <Button size="sm" variant="ghost" className="ml-auto shrink-0" onClick={() => onPick(null)}>
            <X className="size-4" /> Show everyone
          </Button>
        </div>
      )}
      {open && (
        <div className="border-t border-zinc-100 px-3 py-2 dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <Input autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && onClose()} placeholder="Show only messages from…" />
            <Button size="sm" variant="ghost" onClick={onClose} title="Close">
              <X className="size-4" />
            </Button>
          </div>
          {senders.isPending ? (
            <Loading />
          ) : (
            <ul className="mt-1 max-h-[40vh] overflow-y-auto">
              {list.map((s) => (
                <li key={s.person.userId}>
                  <button
                    type="button"
                    onClick={() => onPick(s.person.userId)}
                    className={cx(
                      'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-zinc-50 dark:hover:bg-zinc-800/60',
                      s.person.userId === sender && 'bg-brand-50 dark:bg-brand-500/15',
                    )}
                  >
                    <Avatar id={s.person.userId} name={s.person.displayName} mediaId={s.person.photoMediaId} size={28} />
                    <span className="truncate">{s.isOwner ? `${s.person.displayName} (you)` : s.person.displayName}</span>
                    <span className="ml-auto shrink-0 text-xs text-zinc-500">{fmtNum(s.messageCount)}</span>
                  </button>
                </li>
              ))}
              {list.length === 0 && <li className="px-2 py-1.5 text-sm text-zinc-500">No one found.</li>}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
