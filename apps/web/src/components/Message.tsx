import type { MediaDTO, MediaRepairOneDTO, MessageDTO, MessageVersionDTO } from '@safetygram/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleCheck, CircleMinus, Download, FileText, History, MapPin, Reply, Share2, Trash2, UserRound, Video } from 'lucide-react'
import { type CSSProperties, Fragment, type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import { api } from '../lib/api'
import { DELETED_HOW, fmtBytes, fmtDuration, fmtFull, fmtTime } from '../lib/format'
import { CallView, callOf, callSummary, videoChatText } from './Call'
import { IconThumb } from './IconThumb'
import { downloadUrl, PhotoViewer } from './MediaViewer'
import { RichMessage } from './RichMessage'
import { Avatar, Badge, Button, cx, ErrorBox, Modal, Spinner } from './ui'

const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,:;"')\]!?])/g

export function Linkified({ text }: { text: string }) {
  const parts = text.split(URL_RE)
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <a key={i} href={p} target="_blank" rel="noreferrer noopener" className="break-all text-brand-600 underline decoration-brand-600/30 hover:decoration-brand-600 dark:text-brand-100">
            {p}
          </a>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  )
}

/** Render server snippets: … marks a match. */
export function Highlighted({ text }: { text: string }) {
  const out: ReactNode[] = []
  const re = /([\s\S]*?)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    out.push(<mark key={m.index}>{m[1]}</mark>)
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return <>{out}</>
}

const STATE_LABEL: Record<string, string> = {
  pending: 'Not downloaded',
  queued: 'Downloading…',
  skipped_policy: 'Not saved (media policy)',
  too_large: 'Not saved (too large)',
  purged: 'Removed (time limit)',
  failed: 'Download failed',
  unavailable: 'No longer available on Telegram',
}

export function MediaPlaceholder({ m, label, rowid }: { m: MediaDTO; label: string; rowid: number }) {
  const qc = useQueryClient()
  const fetchNow = useMutation({
    mutationFn: () => api.post<{ queued: boolean }>(`/api/media/${m.id}/fetch`),
    onSuccess: () => setTimeout(() => void qc.invalidateQueries({ queryKey: ['messages'] }), 3000),
  })
  const [repairOpen, setRepairOpen] = useState(false)
  const repair = useMutation({
    mutationFn: () => api.post<MediaRepairOneDTO>(`/api/media/${m.id}/repair`, { rowid }),
    onSettled: () => setRepairOpen(true),
  })
  const closeRepair = () => {
    setRepairOpen(false)
    if (repair.data?.fixed) void qc.invalidateQueries({ queryKey: ['messages'] })
  }
  const canFetch = ['pending', 'skipped_policy', 'too_large', 'purged', 'failed'].includes(m.state)
  return (
    <div className="flex items-center gap-3 rounded-lg bg-black/5 px-3 py-2 text-xs dark:bg-white/5">
      <FileText className="size-5 shrink-0 opacity-60" />
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{m.fileName || label}</div>
        <div className="opacity-70">
          {STATE_LABEL[m.state] ?? m.state}
          {m.size ? ` · ${fmtBytes(m.size)}` : ''}
          {m.duration ? ` · ${fmtDuration(m.duration)}` : ''}
        </div>
      </div>
      {canFetch && (
        <Button size="sm" variant="ghost" busy={fetchNow.isPending} onClick={() => fetchNow.mutate()} title="Try to download it now">
          {fetchNow.data?.queued ? 'Queued' : 'Fetch'}
        </Button>
      )}
      {m.state !== 'queued' && (
        <Button size="sm" variant="ghost" busy={repair.isPending} onClick={() => repair.mutate()} title="Search other copies of this message and its backups for the file">
          Repair
        </Button>
      )}
      {m.state === 'queued' && <Spinner className="size-4" />}
      <Modal open={repairOpen} onClose={closeRepair} title={repair.data ? (repair.data.fixed ? 'Repaired' : 'Could not repair') : 'Repair failed'}>
        <ErrorBox error={repair.error} />
        {repair.data && (
          <div className="space-y-3 text-sm">
            <p className="font-medium">{repair.data.summary}</p>
            <ol className="space-y-2">
              {repair.data.steps.map((s, i) => (
                <li key={i} className="flex gap-2">
                  {s.ok ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-600" /> : <CircleMinus className="mt-0.5 size-4 shrink-0 text-zinc-400" />}
                  <div>
                    <div className="font-medium">{s.check}</div>
                    <div className="text-zinc-600 dark:text-zinc-400">{s.result}</div>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        )}
        <div className="mt-4 flex justify-end">
          <Button variant="primary" onClick={closeRepair}>
            {repair.data?.fixed ? 'Show it' : 'Close'}
          </Button>
        </div>
      </Modal>
    </div>
  )
}

export function Photo({ media, caption, style }: { media: MediaDTO; caption: string | null; style?: CSSProperties }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="block cursor-zoom-in" title="View">
        <img src={media.url!} alt="" loading="lazy" style={style} className="max-h-96 max-w-full rounded-lg bg-black/5 object-contain" />
      </button>
      {open && <PhotoViewer media={media} caption={caption} onClose={() => setOpen(false)} />}
    </>
  )
}

function MediaView({ msg }: { msg: MessageDTO }) {
  const main = msg.media.find((m) => m.role === 'main')
  const thumb = msg.media.find((m) => m.role === 'thumbnail' || m.role === 'cover')
  if (!main) return null
  if (!main.url) {
    return (
      <div className="space-y-1">
        {thumb?.url && (msg.kind === 'video' || msg.kind === 'animation' || msg.kind === 'video_note') && (
          <img src={thumb.url} alt="" className="max-h-40 rounded-lg opacity-60" loading="lazy" />
        )}
        <MediaPlaceholder m={main} label={msg.kind} rowid={msg.rowid} />
      </div>
    )
  }
  const ratio = main.width && main.height ? { aspectRatio: `${main.width} / ${main.height}` } : undefined
  switch (msg.kind) {
    case 'photo':
      return (
        <Photo media={main} caption={msg.text} style={ratio} />
      )
    case 'sticker':
      if (main.mime === 'video/webm') return <video src={main.url} autoPlay loop muted playsInline className="size-40" />
      if (main.mime === 'application/x-tgsticker')
        return thumb?.url ? <img src={thumb.url} alt="sticker" className="size-40 object-contain" /> : <span className="text-4xl">{String(msg.extra?.emoji ?? '🎭')}</span>
      return <img src={main.url} alt="sticker" loading="lazy" className="size-40 object-contain" />
    case 'animation':
      return <video src={main.url} autoPlay loop muted playsInline style={ratio} className="max-h-80 max-w-full rounded-lg" />
    case 'video':
      return <video src={main.url} controls preload="metadata" poster={thumb?.url ?? undefined} style={ratio} className="max-h-96 max-w-full rounded-lg bg-black" />
    case 'video_note':
      return <video src={main.url} controls preload="metadata" poster={thumb?.url ?? undefined} className="size-56 rounded-full bg-black object-cover" />
    case 'voice':
    case 'audio':
      return (
        <div className="space-y-1">
          {msg.kind === 'audio' && (
            <div className="text-xs font-medium">
              {[msg.extra?.performer, msg.extra?.title].filter(Boolean).join(' — ') || main.fileName}
            </div>
          )}
          <audio src={main.url} controls preload="none" className="h-10 w-72 max-w-full" />
        </div>
      )
    default:
      return (
        <a href={downloadUrl(main)} className="flex items-center gap-3 rounded-lg bg-black/5 px-3 py-2 text-sm hover:bg-black/10 dark:bg-white/5 dark:hover:bg-white/10">
          <Download className="size-5 shrink-0" />
          <span className="min-w-0">
            <span className="block truncate font-medium">{main.fileName ?? 'File'}</span>
            <span className="text-xs opacity-70">{fmtBytes(main.size)}</span>
          </span>
        </a>
      )
  }
}

function Extra({ msg }: { msg: MessageDTO }) {
  const e = msg.extra ?? {}
  switch (msg.kind) {
    case 'location':
      return (
        <a
          href={`https://www.openstreetmap.org/?mlat=${e.lat}&mlon=${e.lon}#map=16/${e.lat}/${e.lon}`}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-2 text-sm text-brand-600 hover:underline"
        >
          <MapPin className="size-4" /> {String(e.title ?? `${Number(e.lat).toFixed(5)}, ${Number(e.lon).toFixed(5)}`)}
        </a>
      )
    case 'contact':
      return (
        <div className="flex items-center gap-2 text-sm">
          <UserRound className="size-4" /> {String(e.name ?? '')} {e.phone ? <span className="opacity-70">+{String(e.phone)}</span> : null}
        </div>
      )
    case 'call':
      return <CallView msg={msg} />
    case 'expired_media':
      return <div className="text-sm italic opacity-70">Self-destructing media (expired before saving)</div>
    case 'other':
      return <div className="text-sm italic opacity-60">Unsupported message type ({String(e.type ?? 'unknown')})</div>
    default:
      return null
  }
}

function HistoryModal({ msg, onClose }: { msg: MessageDTO; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['history', msg.rowid, msg.editCount],
    queryFn: () => api.get<{ versions: MessageVersionDTO[]; sources: { id: number; kind: string; label: string | null }[] }>(`/api/messages/${msg.rowid}/history`),
  })
  const versions = q.data?.versions ?? []
  return (
    <Modal open onClose={onClose} title={`Edit history${versions.length > 1 ? ` (${versions.length - 1} edit${versions.length > 2 ? 's' : ''})` : ''}`}>
      {q.isPending ? (
        <Spinner />
      ) : (
        <div className="space-y-4">
          <ErrorBox error={q.error} />
          <ol className="space-y-3">
            {versions.map((v, i) => {
              const current = i === versions.length - 1
              return (
                <li
                  key={v.versionAt}
                  className={cx('rounded-lg p-3 text-sm', current ? 'bg-zinc-50 ring-1 ring-zinc-200 dark:bg-zinc-800/60 dark:ring-zinc-700' : 'bg-amber-50 dark:bg-amber-900/30')}
                >
                  <div className="mb-1 flex flex-wrap items-center gap-x-2 text-xs text-zinc-500">
                    <span className="font-medium text-zinc-700 dark:text-zinc-300">{i === 0 ? 'Original' : `Edit ${i}`}</span>
                    {current && <Badge tone="blue">current</Badge>}
                    <span>
                      {i === 0 ? 'sent' : 'edited'} {fmtFull(v.versionAt)}
                    </span>
                  </div>
                  {v.media && v.media.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-2">
                      {v.media.map((m) =>
                        m.url && (m.kind === 'photo' || m.mime?.startsWith('image/')) ? (
                          <Photo key={m.id} media={m} caption={v.text} style={{ maxHeight: '10rem' }} />
                        ) : m.url && m.mime?.startsWith('video/') ? (
                          <video key={m.id} src={m.url} controls preload="metadata" className="max-h-40 rounded-lg bg-black" />
                        ) : m.url ? (
                          <a key={m.id} href={downloadUrl(m)} className="flex items-center gap-2 rounded-lg bg-black/5 px-3 py-2 text-xs hover:bg-black/10 dark:bg-white/5">
                            <Download className="size-4" /> {m.fileName ?? m.kind}
                          </a>
                        ) : (
                          <span key={m.id} className="rounded-lg bg-black/5 px-3 py-2 text-xs opacity-70 dark:bg-white/5">
                            {m.fileName ?? m.kind}: {STATE_LABEL[m.state] ?? m.state}
                          </span>
                        ),
                      )}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap">{v.text ?? <em className="opacity-60">(no text)</em>}</div>
                </li>
              )
            })}
          </ol>
          <div className="text-xs text-zinc-500">
            Seen in: {q.data?.sources.map((s) => (s.kind === 'live' ? 'live session' : s.label || s.kind)).join(', ')}
          </div>
        </div>
      )}
    </Modal>
  )
}

export function MessageBubble({ msg, showSender, isGroup, avatars = false }: { msg: MessageDTO; showSender: boolean; isGroup: boolean; avatars?: boolean }) {
  const [history, setHistory] = useState(false)
  const deleted = msg.deletedAt !== null
  const edited = msg.editCount > 0
  const own = msg.isOutgoing
  if (msg.kind === 'service') {
    // "changed the group photo": the new photo beside the notice.
    const photo = msg.media.find((m) => m.role === 'main' && m.kind === 'chat_photo' && m.url)
    return (
      <div className="flex items-center justify-center gap-2 py-1">
        {photo && <IconThumb id={msg.chatId} name={msg.text ?? ''} mediaId={photo.id} size={28} caption={msg.text} />}
        <span className={cx('m-service rounded-full bg-black/10 px-3 py-0.5 text-xs text-zinc-700 dark:bg-white/10 dark:text-zinc-300', deleted && 'line-through')}>
          {msg.sender?.displayName ?? msg.senderChatTitle ?? 'Someone'} {msg.text}
        </span>
      </div>
    )
  }
  if (msg.kind === 'call' && callOf(msg).scope === 'video_chat') {
    return (
      <div className="flex justify-center py-1">
        <span className={cx('m-service inline-flex items-center gap-1.5 rounded-full bg-black/10 px-3 py-0.5 text-xs text-zinc-700 dark:bg-white/10 dark:text-zinc-300', deleted && 'line-through')}>
          <Video className="size-3.5 shrink-0" /> {msg.sender?.displayName ?? msg.senderChatTitle ?? 'Someone'} {videoChatText(callOf(msg))}
        </span>
      </div>
    )
  }
  // Stickers never show their text (an export's emoji), so they never get a bubble either.
  const bare = msg.kind === 'sticker' || (msg.kind === 'video_note' && !msg.text)
  const senderName = msg.sender?.displayName ?? msg.senderChatTitle ?? 'Unknown'
  // Sent through an inline bot ("Alice via @gif"): Alice is the sender.
  const viaBot = typeof msg.extra?.viaBot === 'string' ? msg.extra.viaBot : null
  const avatar = avatars && !own
  return (
    <div className={cx('flex px-3 py-0.5', own ? 'justify-end' : 'justify-start', avatar && 'gap-2')}>
      {avatar &&
        (showSender ? (
          <Link to={msg.sender ? `/people/${msg.sender.userId}` : '#'} className="shrink-0 self-start" title={senderName}>
            <Avatar
              id={msg.sender?.userId ?? msg.senderChatId ?? 0}
              name={senderName}
              mediaId={msg.sender?.photoMediaId}
              deleted={!!msg.sender?.deletedAt}
              size={34}
            />
          </Link>
        ) : (
          <span className="w-[34px] shrink-0" />
        ))}
      <div
        className={cx(
          'relative max-w-[min(36rem,85%)] rounded-2xl text-[15px] leading-snug shadow-sm',
          !bare && (own ? 'm-bubble m-bubble-own' : 'm-bubble'),
          !bare && edited && 'm-bubble-edited',
          deleted && 'm-bubble-deleted',
          bare
            ? 'bg-transparent shadow-none'
            : edited
              ? 'bg-amber-100 dark:bg-amber-900/50' // edited: its earlier versions are kept
              : own
                ? 'bg-[#e1f7d5] dark:bg-[#2b5278]'
                : 'bg-white dark:bg-zinc-800',
          !bare && 'px-3 py-1.5',
          deleted && 'ring-2 ring-red-500/70',
        )}
      >
        {edited && (
          <button
            type="button"
            onClick={() => setHistory(true)}
            className={cx(
              'm-edited-pin absolute -top-2 z-10 flex size-6 items-center justify-center rounded-full bg-amber-400 text-amber-950 shadow ring-2 ring-white hover:bg-amber-300 dark:ring-zinc-900',
              own ? '-left-2' : '-right-2',
            )}
            title={`Edited${msg.editCount > 1 ? ` ${msg.editCount} times` : ''}: show the earlier versions`}
            aria-label="Show the earlier versions"
          >
            <History className="size-3.5" />
          </button>
        )}
        {showSender && isGroup && !own ? (
          <div className="m-sender mb-0.5 text-sm text-brand-600 dark:text-brand-100">
            <Link to={msg.sender ? `/people/${msg.sender.userId}` : '#'} className="font-semibold hover:underline">
              {senderName}
              {msg.sender?.deletedAt ? ' 👻' : ''}
            </Link>
            {viaBot && <span className="opacity-70"> via {viaBot}</span>}
          </div>
        ) : (
          viaBot && <div className="mb-0.5 text-xs opacity-70">via {viaBot}</div>
        )}
        {msg.forward && (
          <div className="mb-1 flex items-center gap-1 border-l-2 border-brand-500 pl-2 text-xs text-brand-700 dark:text-brand-100">
            <Share2 className="size-3" /> Forwarded from {msg.forward.name ?? 'unknown'}
          </div>
        )}
        {msg.replyTo && (
          <div className="mb-1 flex items-center gap-1 text-xs opacity-60">
            <Reply className="size-3" /> reply
          </div>
        )}
        {msg.kind === 'rich' && <RichMessage msg={msg} />}
        {msg.media.length > 0 && msg.kind !== 'rich' && (
          <div className={cx(msg.text && 'mb-1')}>
            <MediaView msg={msg} />
          </div>
        )}
        <Extra msg={msg} />
        {msg.text && msg.kind !== 'sticker' && msg.kind !== 'rich' && msg.kind !== 'call' && (
          <div className="break-words whitespace-pre-wrap">
            <Linkified text={msg.text} />
          </div>
        )}
        <div className={cx('mt-0.5 flex items-center justify-end gap-1.5 text-[11px]', bare ? 'text-zinc-600 dark:text-zinc-400' : 'opacity-60')}>
          {msg.editCount > 0 && (
            <button onClick={() => setHistory(true)} className="inline-flex items-center gap-0.5 font-medium text-amber-700 hover:underline dark:text-amber-300" title="Show the earlier versions">
              <History className="size-3" /> edited{msg.editCount > 1 ? ` ×${msg.editCount}` : ''}
            </button>
          )}
          <span title={fmtFull(msg.date * 1000)}>{fmtTime(msg.date)}</span>
        </div>
        {deleted && (
          <div className="mt-1 flex items-center gap-1 border-t border-red-500/30 pt-1 text-[11px] font-medium text-red-600 dark:text-red-400">
            <Trash2 className="size-3" /> {DELETED_HOW[msg.deletedHow ?? ''] ?? 'deleted'} · {fmtFull(msg.deletedAt!)}
          </div>
        )}
      </div>
      {history && <HistoryModal msg={msg} onClose={() => setHistory(false)} />}
    </div>
  )
}

/** Compact one-line rendering for search results and feeds. */
export function MessageLine({ msg, chatTitle, snippet }: { msg: MessageDTO; chatTitle: string; snippet?: string }) {
  return (
    <Link
      to={`/chats/${msg.accountId}/${msg.chatId}?at=${msg.date}&focus=${msg.rowid}`}
      className="m-line block rounded-lg px-4 py-3 hover:bg-zinc-50 dark:hover:bg-zinc-800/60"
    >
      <div className="flex flex-wrap items-center gap-x-2 text-xs text-zinc-500">
        <span className="min-w-0 truncate font-medium text-zinc-700 dark:text-zinc-300">{chatTitle}</span>
        <span>·</span>
        <span className="min-w-0 truncate">{msg.isOutgoing ? 'You' : (msg.sender?.displayName ?? msg.senderChatTitle ?? '')}</span>
        <span className="ml-auto shrink-0">{fmtFull(msg.date * 1000)}</span>
      </div>
      <div className="mt-0.5 line-clamp-3 text-sm">
        {snippet ? (
          <Highlighted text={snippet} />
        ) : msg.kind === 'call' ? (
          <span className="opacity-80">{callSummary(msg)}</span>
        ) : (
          msg.text || <span className="italic opacity-60">[{msg.kind}]</span>
        )}
      </div>
      <div className="mt-1 flex gap-1.5">
        {msg.deletedAt && (
          <Badge tone="red">
            <Trash2 className="size-3" /> {DELETED_HOW[msg.deletedHow ?? ''] ?? 'deleted'} {fmtFull(msg.deletedAt)}
          </Badge>
        )}
        {msg.editCount > 0 && <Badge tone="amber">edited</Badge>}
        {msg.media.length > 0 && <Badge>{msg.kind}</Badge>}
      </div>
    </Link>
  )
}
