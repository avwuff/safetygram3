import { type MediaDTO, type MessageDTO, type RichBlock, type RichDoc, type RichInline, safeLinkUrl } from '@safetygram/shared'
import { ChevronRight, Download, ExternalLink, MapPin, MessagesSquare } from 'lucide-react'
import { Fragment, type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import { fmtBytes, fmtFull } from '../lib/format'
import { downloadUrl } from './MediaViewer'
import { Linkified, MediaPlaceholder, Photo } from './Message'
import { cx } from './ui'

/** A Telegram rich message: headings, lists, tables, quotes, media and so on. */
export function RichMessage({ msg }: { msg: MessageDTO }) {
  const doc = (msg.extra as { rich?: RichDoc } | null)?.rich
  if (!doc) return msg.text ? <div className="break-words whitespace-pre-wrap">{msg.text}</div> : null
  const ctx: Ctx = { msg, media: (ref) => (ref ? msg.media.find((m) => m.ref === ref && m.role === 'main') : undefined) }
  return (
    <div dir={doc.rtl ? 'rtl' : undefined} className="space-y-2 break-words">
      <Blocks blocks={doc.blocks} ctx={ctx} />
      {doc.partial && <div className="text-xs italic opacity-60">Telegram sent only the start of this message; the rest is saved when the account is next online.</div>}
    </div>
  )
}

interface Ctx {
  msg: MessageDTO
  media: (ref: string | null) => MediaDTO | undefined
}

function Blocks({ blocks, ctx }: { blocks: RichBlock[]; ctx: Ctx }) {
  return (
    <>
      {blocks.map((b, i) => (
        <Block key={i} b={b} ctx={ctx} />
      ))}
    </>
  )
}

const TEXT_CLASS: Record<string, string> = {
  title: 'text-xl font-bold leading-tight',
  subtitle: 'text-base font-medium opacity-80',
  h1: 'text-lg font-bold leading-tight',
  h2: 'text-base font-bold',
  h3: 'text-[15px] font-semibold',
  h4: 'text-sm font-semibold uppercase tracking-wide opacity-80',
  kicker: 'text-xs font-semibold uppercase tracking-wide text-brand-600 dark:text-brand-100',
  p: '',
  footer: 'text-xs opacity-60',
  thinking: 'border-l-2 border-zinc-400/50 pl-2 text-sm italic opacity-70',
}

function Block({ b, ctx }: { b: RichBlock; ctx: Ctx }): ReactNode {
  switch (b.k) {
    case 'title':
    case 'subtitle':
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'kicker':
    case 'p':
    case 'footer':
    case 'thinking':
      return (
        <div className={cx('whitespace-pre-wrap', TEXT_CLASS[b.k])}>
          <Inline c={b.c} />
        </div>
      )
    case 'pre':
      return (
        <pre className="overflow-x-auto rounded-lg bg-black/5 p-2 font-mono text-[13px] dark:bg-white/10" title={b.lang}>
          <Inline c={b.c} />
        </pre>
      )
    case 'byline':
      return (
        <div className="text-xs opacity-70">
          <Inline c={b.c} />
          {b.date ? ` · ${fmtFull(b.date * 1000)}` : ''}
        </div>
      )
    case 'hr':
      return <hr className="border-black/10 dark:border-white/15" />
    case 'math':
      return <div className="overflow-x-auto font-mono text-sm">{b.expr}</div>
    case 'list': {
      const ordered = b.items.some((it) => /^\d/.test(it.label))
      return (
        <ul className="space-y-1">
          {b.items.map((it, i) => (
            <li key={i} className="flex gap-2">
              <span className="shrink-0 tabular-nums opacity-70">
                {it.checkbox ? <input type="checkbox" checked={!!it.checked} readOnly className="pointer-events-none rounded" /> : it.label || (ordered ? `${i + 1}.` : '•')}
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <Blocks blocks={it.blocks} ctx={ctx} />
              </div>
            </li>
          ))}
        </ul>
      )
    }
    case 'quote':
      return <Quote b={b} ctx={ctx} />
    case 'media':
      return <RichMedia b={b} ctx={ctx} />
    case 'gallery':
      return (
        <figure className="space-y-1">
          <div className="grid grid-cols-2 gap-1">
            <Blocks blocks={b.blocks} ctx={ctx} />
          </div>
          {b.caption && (
            <figcaption className="text-xs opacity-70">
              <Inline c={b.caption} />
            </figcaption>
          )}
        </figure>
      )
    case 'embed':
      return (
        <div className="space-y-1">
          <a href={safeLinkUrl(b.url) ?? undefined} target="_blank" rel="noreferrer noopener" className="flex items-center gap-1 text-sm break-all text-brand-600 underline dark:text-brand-100">
            <ExternalLink className="size-3.5 shrink-0" /> {b.url}
          </a>
          {b.caption && (
            <div className="text-xs opacity-70">
              <Inline c={b.caption} />
            </div>
          )}
        </div>
      )
    case 'post':
      return (
        <div className="space-y-1 rounded-lg border border-black/10 p-2 dark:border-white/15">
          <a href={safeLinkUrl(b.url) ?? undefined} target="_blank" rel="noreferrer noopener" className="text-sm font-semibold hover:underline">
            {b.author}
          </a>
          {b.date ? <div className="text-xs opacity-60">{fmtFull(b.date * 1000)}</div> : null}
          <Blocks blocks={b.blocks} ctx={ctx} />
        </div>
      )
    case 'chat':
      return (
        <a
          href={b.username ? `https://t.me/${b.username}` : undefined}
          target="_blank"
          rel="noreferrer noopener"
          className="flex items-center gap-2 rounded-lg bg-black/5 px-3 py-2 text-sm hover:bg-black/10 dark:bg-white/5 dark:hover:bg-white/10"
        >
          <MessagesSquare className="size-4 shrink-0" />
          <span className="truncate font-medium">{b.title}</span>
          {b.username && <span className="truncate text-xs opacity-60">@{b.username}</span>}
        </a>
      )
    case 'table':
      return (
        <figure className="space-y-1">
          <div className="overflow-x-auto">
            <table className={cx('text-sm', b.bordered && 'border-collapse [&_td]:border [&_td]:border-black/15 [&_th]:border [&_th]:border-black/15 dark:[&_td]:border-white/20 dark:[&_th]:border-white/20')}>
              <tbody>
                {b.rows.map((row, i) => (
                  <tr key={i} className={cx(b.striped && i % 2 === 1 && 'bg-black/5 dark:bg-white/5')}>
                    {row.map((cell, j) => {
                      const Tag = cell.header ? 'th' : 'td'
                      return (
                        <Tag key={j} colSpan={cell.colspan} rowSpan={cell.rowspan} className={cx('px-2 py-1 align-top', cell.header && 'font-semibold', cell.align === 'center' ? 'text-center' : cell.align === 'right' ? 'text-right' : 'text-left')}>
                          <Inline c={cell.c} />
                        </Tag>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {b.caption && (
            <figcaption className="text-xs opacity-70">
              <Inline c={b.caption} />
            </figcaption>
          )}
        </figure>
      )
    case 'details':
      return (
        <details open={b.open} className="group rounded-lg bg-black/5 px-3 py-2 dark:bg-white/5">
          <summary className="flex cursor-pointer list-none items-center gap-1 font-medium">
            <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" />
            <Inline c={b.header} />
          </summary>
          <div className="mt-2 space-y-2">
            <Blocks blocks={b.blocks} ctx={ctx} />
          </div>
        </details>
      )
    case 'related':
      return (
        <div className="space-y-1">
          <div className="text-sm font-semibold">
            <Inline c={b.header} />
          </div>
          {b.articles.map((a, i) => (
            <a key={i} href={safeLinkUrl(a.url) ?? undefined} target="_blank" rel="noreferrer noopener" className="block rounded-lg bg-black/5 px-3 py-1.5 text-sm hover:bg-black/10 dark:bg-white/5 dark:hover:bg-white/10">
              <div className="font-medium">{a.title || a.url}</div>
              {a.description && <div className="line-clamp-2 text-xs opacity-70">{a.description}</div>}
            </a>
          ))}
        </div>
      )
    case 'map':
      return (
        <div className="space-y-1">
          <a
            href={`https://www.openstreetmap.org/?mlat=${b.lat}&mlon=${b.lon}#map=16/${b.lat}/${b.lon}`}
            target="_blank"
            rel="noreferrer noopener"
            className="flex items-center gap-2 text-sm text-brand-600 underline dark:text-brand-100"
          >
            <MapPin className="size-4 shrink-0" /> {b.lat.toFixed(5)}, {b.lon.toFixed(5)}
          </a>
          {b.caption && (
            <div className="text-xs opacity-70">
              <Inline c={b.caption} />
            </div>
          )}
        </div>
      )
    case 'buttons':
      return (
        <div className="flex flex-wrap gap-1">
          {b.buttons.map((x, i) =>
            safeLinkUrl(x.url) ? (
              <a key={i} href={safeLinkUrl(x.url)!} target="_blank" rel="noreferrer noopener" className="rounded-lg bg-black/5 px-3 py-1 text-sm hover:bg-black/10 dark:bg-white/10 dark:hover:bg-white/15">
                <Inline c={x.c} />
              </a>
            ) : (
              <span key={i} className="rounded-lg bg-black/5 px-3 py-1 text-sm opacity-70 dark:bg-white/10">
                <Inline c={x.c} />
              </span>
            ),
          )}
        </div>
      )
    case 'unsupported':
      return <div className="text-xs italic opacity-60">[part of this message can't be shown{b.type ? ` (${b.type})` : ''}]</div>
    default:
      return null
  }
}

function Quote({ b, ctx }: { b: Extract<RichBlock, { k: 'quote' }>; ctx: Ctx }) {
  const [open, setOpen] = useState(!b.expandable)
  return (
    <blockquote className={cx('space-y-1 border-l-[3px] border-brand-500 pl-2', b.pull && 'text-center text-base italic')}>
      <div className={cx('space-y-1', !open && 'line-clamp-3')}>
        <Blocks blocks={b.blocks} ctx={ctx} />
      </div>
      {b.expandable && (
        <button type="button" onClick={() => setOpen((v) => !v)} className="text-xs text-brand-600 hover:underline dark:text-brand-100">
          {open ? 'Show less' : 'Show more'}
        </button>
      )}
      {b.credit && (
        <div className="text-xs opacity-70">
          — <Inline c={b.credit} />
        </div>
      )}
    </blockquote>
  )
}

function RichMedia({ b, ctx }: { b: Extract<RichBlock, { k: 'media' }>; ctx: Ctx }) {
  const m = ctx.media(b.ref)
  const caption = b.caption || b.credit ? (
    <figcaption className="text-xs opacity-70">
      {b.caption && <Inline c={b.caption} />}
      {b.credit && (
        <span className="opacity-80">
          {b.caption ? ' · ' : ''}
          <Inline c={b.credit} />
        </span>
      )}
    </figcaption>
  ) : null
  let body: ReactNode
  if (!m) body = <div className="rounded-lg bg-black/5 px-3 py-2 text-xs italic opacity-70 dark:bg-white/5">[{b.name ?? b.kind} not saved]</div>
  else if (!m.url) body = <MediaPlaceholder m={m} label={b.name ?? b.kind} rowid={ctx.msg.rowid} />
  else {
    const ratio = m.width && m.height ? { aspectRatio: `${m.width} / ${m.height}` } : undefined
    switch (b.kind) {
      case 'photo':
        body = <Photo media={m} caption={null} style={ratio} />
        break
      case 'animation':
        body = <video src={m.url} autoPlay loop muted playsInline style={ratio} className="max-h-80 max-w-full rounded-lg" />
        break
      case 'video':
        body = <video src={m.url} controls loop={b.loop} preload="metadata" style={ratio} className="max-h-96 max-w-full rounded-lg bg-black" />
        break
      case 'audio':
      case 'voice':
        body = (
          <div className="space-y-1">
            {b.name && <div className="text-xs font-medium">{b.name}</div>}
            <audio src={m.url} controls preload="none" className="h-10 w-72 max-w-full" />
          </div>
        )
        break
      default:
        body = (
          <a href={downloadUrl(m)} className="flex items-center gap-3 rounded-lg bg-black/5 px-3 py-2 text-sm hover:bg-black/10 dark:bg-white/5 dark:hover:bg-white/10">
            <Download className="size-5 shrink-0" />
            <span className="min-w-0">
              <span className="block truncate font-medium">{m.fileName ?? b.name ?? 'File'}</span>
              <span className="text-xs opacity-70">{fmtBytes(m.size)}</span>
            </span>
          </a>
        )
    }
  }
  return (
    <figure className={cx('space-y-1', b.spoiler && 'blur-md transition hover:blur-none')} title={b.spoiler ? 'Spoiler: hover to show' : undefined}>
      {body}
      {caption}
    </figure>
  )
}

function Inline({ c }: { c: RichInline[] }) {
  return (
    <>
      {c.map((x, i) => (
        <Fragment key={i}>{inline(x)}</Fragment>
      ))}
    </>
  )
}

function inline(x: RichInline): ReactNode {
  if (typeof x === 'string') return <Linkified text={x} />
  switch (x.k) {
    case 'b':
      return (
        <strong>
          <Inline c={x.c} />
        </strong>
      )
    case 'i':
      return (
        <em>
          <Inline c={x.c} />
        </em>
      )
    case 'u':
      return (
        <u>
          <Inline c={x.c} />
        </u>
      )
    case 's':
      return (
        <s>
          <Inline c={x.c} />
        </s>
      )
    case 'sub':
      return (
        <sub>
          <Inline c={x.c} />
        </sub>
      )
    case 'sup':
      return (
        <sup>
          <Inline c={x.c} />
        </sup>
      )
    case 'mark':
      return (
        <mark className="rounded bg-amber-200/70 px-0.5 dark:bg-amber-500/40">
          <Inline c={x.c} />
        </mark>
      )
    case 'code':
      return (
        <code className="rounded bg-black/5 px-1 font-mono text-[0.9em] dark:bg-white/10">
          <Inline c={x.c} />
        </code>
      )
    case 'spoiler':
      return (
        <span className="rounded bg-zinc-500/60 text-transparent transition hover:bg-transparent hover:text-inherit" title="Spoiler: hover to show">
          <Inline c={x.c} />
        </span>
      )
    case 'link':
      return (
        <a href={safeLinkUrl(x.url) ?? undefined} target="_blank" rel="noreferrer noopener" className="text-brand-600 underline decoration-brand-600/30 hover:decoration-brand-600 dark:text-brand-100">
          <InlinePlain c={x.c} />
        </a>
      )
    case 'user':
      return x.user ? (
        <Link to={`/people/${x.user}`} className="text-brand-600 hover:underline dark:text-brand-100">
          <InlinePlain c={x.c} />
        </Link>
      ) : (
        <a href={`https://t.me/${x.username}`} target="_blank" rel="noreferrer noopener" className="text-brand-600 hover:underline dark:text-brand-100">
          <InlinePlain c={x.c} />
        </a>
      )
    case 'math':
      return <span className="font-mono">{x.expr}</span>
    case 'diff':
      return (
        <>
          <del className="bg-red-500/15">
            <Inline c={x.old} />
          </del>
          <ins className="bg-emerald-500/15 no-underline">
            <Inline c={x.c} />
          </ins>
        </>
      )
    case 'ref':
      return (
        <sup className="opacity-70" title={x.name}>
          <Inline c={x.c} />
        </sup>
      )
    default:
      return null
  }
}

/** Inline text inside a link: its plain parts aren't made into links again. */
function InlinePlain({ c }: { c: RichInline[] }) {
  return (
    <>
      {c.map((x, i) => (
        <Fragment key={i}>{typeof x === 'string' ? x : inline(x)}</Fragment>
      ))}
    </>
  )
}
