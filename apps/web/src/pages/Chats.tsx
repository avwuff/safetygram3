import type { ChatDTO, MessageDTO, MessagePage } from '@safetygram/shared'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowLeft, CalendarDays, DownloadCloud, Merge, MessagesSquare, Pencil, Search, SlidersHorizontal, Trash2 } from 'lucide-react'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { ChatPolicyModal } from '../components/ChatPolicy'
import { MergeChatModal, PersonActions, RenameChatModal, isUnresolved } from '../components/Consolidate'
import { MessageBubble } from '../components/Message'
import { Avatar, Badge, Button, cx, Empty, Input, Loading, Spinner, Tabs } from '../components/ui'
import { api, qs } from '../lib/api'
import { fmtDay, fmtFull, fmtListDate, fmtNum, KIND_LABEL } from '../lib/format'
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
      <div className={cx('w-full shrink-0 border-r border-zinc-200 bg-white md:w-80 dark:border-zinc-800 dark:bg-zinc-900', selected && 'hidden md:block')}>
        <ChatList selected={selected} />
      </div>
      <div className={cx('min-w-0 flex-1', !selected && 'hidden md:block')}>
        {selected ? (
          <ChatView key={`${selected.accountId}:${selected.chatId}`} accountId={selected.accountId} chatId={selected.chatId} />
        ) : (
          <Empty icon={<MessagesSquare className="size-10" />} title="Select a chat">
            Everything Safetygram has logged is here, including messages that were deleted on Telegram.
          </Empty>
        )}
      </div>
    </div>
  )
}

function ChatList({ selected }: { selected: { accountId: number; chatId: number } | null }) {
  const { accountId, accounts } = useAppState()
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<KindFilter>('all')
  const [logged, setLogged] = useState(true)
  const chats = useQuery({
    queryKey: ['chats', accountId, q, kind, logged],
    queryFn: () => api.get<ChatDTO[]>(`/api/chats${qs({ account: accountId, q, kind: KIND_PARAM[kind], logged, limit: 5000 })}`),
    placeholderData: (prev) => prev,
  })
  const parentRef = useRef<HTMLDivElement>(null)
  const list = chats.data ?? []
  const virt = useVirtualizer({ count: list.length, getScrollElement: () => parentRef.current, estimateSize: () => 64, overscan: 10 })

  return (
    <div className="flex h-full flex-col">
      <div className="space-y-2 border-b border-zinc-200 p-3 dark:border-zinc-800">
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
      </div>
      <div ref={parentRef} className="min-h-0 flex-1 overflow-y-auto">
        {chats.isPending ? (
          <Loading />
        ) : list.length === 0 ? (
          <Empty title="No chats">{logged ? 'Nothing logged yet for this filter.' : 'No chats match.'}</Empty>
        ) : (
          <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
            {virt.getVirtualItems().map((v) => {
              const c = list[v.index]!
              const active = selected?.accountId === c.accountId && selected.chatId === c.chatId
              return (
                <Link
                  key={`${c.accountId}:${c.chatId}`}
                  to={`/chats/${c.accountId}/${c.chatId}`}
                  style={{ position: 'absolute', top: 0, left: 0, right: 0, height: v.size, transform: `translateY(${v.start}px)` }}
                  className={cx('flex items-center gap-3 px-3', active ? 'bg-brand-50 dark:bg-brand-500/15' : 'hover:bg-zinc-50 dark:hover:bg-zinc-800/60')}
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
  error?: string
}
type ChatDetail = ChatDTO & { backfill: BackfillStatus | null }
type PageParam = { before?: string; after?: string; around?: number }

const PAGE = 80

function ChatView({ accountId, chatId }: { accountId: number; chatId: number }) {
  const [sp, setSp] = useSearchParams()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const at = sp.get('at') ? Number(sp.get('at')) : undefined
  const focus = sp.get('focus') ? Number(sp.get('focus')) : undefined
  const [policyOpen, setPolicyOpen] = useState(false)
  const [jumpOpen, setJumpOpen] = useState(false)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)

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

  const pages = useInfiniteQuery({
    queryKey: ['messages', accountId, chatId, at ?? null],
    initialPageParam: (at ? { around: at } : {}) as PageParam,
    queryFn: ({ pageParam }) => api.get<MessagePage>(`/api/chats/${accountId}/${chatId}/messages${qs({ ...pageParam, limit: PAGE })}`),
    getPreviousPageParam: (first) => (first.older ? { before: first.older } : undefined),
    getNextPageParam: (last) => (last.newer ? { after: last.newer } : undefined),
    maxPages: 8,
  })

  useEffect(() => {
    if (backfillRunning) return
    void qc.invalidateQueries({ queryKey: ['messages', accountId, chatId] })
  }, [backfillRunning, qc, accountId, chatId])

  const messages = useMemo(() => pages.data?.pages.flatMap((p) => p.messages) ?? [], [pages.data])
  const atEnd = pages.data ? !pages.hasNextPage : false

  // ---- scrolling: keep position when older messages are prepended
  const scroller = useRef<HTMLDivElement>(null)
  const prevFirst = useRef<number | null>(null)
  const prevHeight = useRef(0)
  const initialScrollDone = useRef(false)
  const [showDown, setShowDown] = useState(false)

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || messages.length === 0) return
    const first = messages[0]!.rowid
    if (!initialScrollDone.current) {
      initialScrollDone.current = true
      const target = focus ? el.querySelector(`[data-rowid="${focus}"]`) : null
      if (target) target.scrollIntoView({ block: 'center' })
      else if (at) {
        const near = el.querySelector('[data-near]')
        near?.scrollIntoView({ block: 'center' })
      } else el.scrollTop = el.scrollHeight
    } else if (prevFirst.current !== null && first !== prevFirst.current) {
      // Content was added above: keep the viewport anchored.
      el.scrollTop += el.scrollHeight - prevHeight.current
    } else if (atEnd && el.scrollHeight - el.scrollTop - el.clientHeight < 200 + (el.scrollHeight - prevHeight.current)) {
      // We were at the bottom and new messages arrived.
      el.scrollTop = el.scrollHeight
    }
    prevFirst.current = first
    prevHeight.current = el.scrollHeight
  }, [messages, focus, at, atEnd])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    if (el.scrollTop < 400 && pages.hasPreviousPage && !pages.isFetchingPreviousPage) void pages.fetchPreviousPage()
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (fromBottom < 400 && pages.hasNextPage && !pages.isFetchingNextPage) void pages.fetchNextPage()
    setShowDown(fromBottom > 600 || !atEnd)
    prevHeight.current = el.scrollHeight
  }

  const jumpToLatest = () => {
    if (at || focus) {
      initialScrollDone.current = false
      setSp({}, { replace: true })
    } else scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })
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
      <header className="flex items-center gap-3 border-b border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900">
        <button onClick={() => navigate('/chats')} className="rounded p-1 hover:bg-zinc-100 md:hidden dark:hover:bg-zinc-800" aria-label="Back">
          <ArrowLeft className="size-5" />
        </button>
        {c ? (
          <>
            <Link to={c.peer ? `/people/${c.peer.userId}` : '#'}>
              <Avatar id={c.chatId} name={c.title} mediaId={c.photoMediaId ?? c.peer?.photoMediaId} deleted={!!c.peer?.deletedAt} size={38} />
            </Link>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <h2 className="truncate font-semibold">{c.title}</h2>
                <Badge>{KIND_LABEL[c.kind]}</Badge>
                {c.customTitle && <Badge title={c.telegramTitle ? `Telegram calls it “${c.telegramTitle}”` : 'A name you set'}>renamed</Badge>}
                {c.wipedAt && (
                  <Badge tone="red" title={`Chat deleted ${fmtFull(c.wipedAt)}`}>
                    <Trash2 className="size-3" /> deleted {fmtFull(c.wipedAt)}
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
                    {c.backfill.error ? ` — ${c.backfill.error}` : ''}
                  </span>
                )}
                {backfill.error && <span className="text-red-600"> · history import could not start: {backfill.error.message}</span>}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {c.peer && isUnresolved(c.peer) && (
                <div className="hidden items-center gap-1 sm:flex">
                  <PersonActions person={c.peer} />
                </div>
              )}
              {isGroup && (
                <Button variant="ghost" size="sm" onClick={() => setRenameOpen(true)} title="Rename this chat">
                  <Pencil className="size-4" />
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => setMergeOpen(true)} title="Merge with another copy of this chat">
                <Merge className="size-4" />
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setJumpOpen((v) => !v)} title="Jump to date">
                <CalendarDays className="size-4" />
              </Button>
              {backfillRunning ? (
                <Button variant="ghost" size="sm" busy={cancelBackfill.isPending} onClick={() => cancelBackfill.mutate()} title="Stop importing history">
                  <Spinner className="size-4" /> Stop
                </Button>
              ) : (
                <Button variant="ghost" size="sm" busy={backfill.isPending} onClick={() => backfill.mutate()} title="Download older history still on Telegram">
                  <DownloadCloud className="size-4" />
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => setPolicyOpen(true)} title="Logging and media settings for this chat">
                <SlidersHorizontal className="size-4" />
              </Button>
            </div>
          </>
        ) : (
          <Spinner />
        )}
      </header>
      {jumpOpen && (
        <div className="flex items-center gap-2 border-b border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900">
          <span className="text-sm">Jump to</span>
          <Input
            type="date"
            className="w-44"
            onChange={(e) => {
              if (!e.target.value) return
              const t = Math.floor(new Date(`${e.target.value}T00:00:00`).getTime() / 1000)
              initialScrollDone.current = false
              setSp({ at: String(t) }, { replace: true })
              setJumpOpen(false)
            }}
          />
        </div>
      )}
      <div className="chat-bg relative min-h-0 flex-1">
        <div ref={scroller} onScroll={onScroll} className="h-full overflow-y-auto py-3" style={{ overflowAnchor: 'none' }}>
          {pages.isPending ? (
            <Loading />
          ) : messages.length === 0 ? (
            <Empty title="No messages logged">
              {c && !c.resolved.logMessages ? 'Logging is off for this chat. Change it with the settings button above.' : 'Try importing older history with the download button above.'}
            </Empty>
          ) : (
            <>
              {pages.hasPreviousPage ? (
                <div className="flex justify-center py-2">
                  <Spinner />
                </div>
              ) : (
                <div className="py-2 text-center text-xs text-zinc-500">Beginning of the log</div>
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
        {showDown && (
          <button
            onClick={jumpToLatest}
            className="absolute right-4 bottom-4 rounded-full bg-white p-2.5 shadow-lg ring-1 ring-zinc-200 hover:bg-zinc-50 dark:bg-zinc-800 dark:ring-zinc-700"
            aria-label="Jump to latest"
          >
            <ArrowDown className="size-5" />
          </button>
        )}
      </div>
      {c && <ChatPolicyModal open={policyOpen} onClose={() => setPolicyOpen(false)} chat={c} />}
      {c && <MergeChatModal open={mergeOpen} onClose={() => setMergeOpen(false)} chat={c} />}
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
  return (
    <>
      {messages.map((m, i) => {
        const prev = messages[i - 1]
        const newDay = !prev || new Date(prev.date * 1000).toDateString() !== new Date(m.date * 1000).toDateString()
        const sameSender = prev && !newDay && prev.sender?.userId === m.sender?.userId && prev.senderChatId === m.senderChatId && m.date - prev.date < 600
        return (
          <Fragment key={m.rowid}>
            {newDay && (
              <div className="sticky top-0 z-10 flex justify-center py-2">
                <span className="rounded-full bg-black/40 px-3 py-0.5 text-xs font-medium text-white backdrop-blur">{fmtDay(m.date)}</span>
              </div>
            )}
            <div
              data-rowid={m.rowid}
              data-near={m.rowid === nearRowid ? '' : undefined}
              className={cx(!sameSender && 'mt-1.5', m.rowid === focus && 'animate-pulse bg-amber-300/30')}
            >
              <MessageBubble msg={m} showSender={!sameSender} isGroup={isGroup} avatars={avatars} />
            </div>
          </Fragment>
        )
      })}
    </>
  )
}
