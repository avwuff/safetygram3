import { type ReactNode, useState } from 'react'
import { fmtNum } from '../lib/format'
import { cx } from './ui'

/** Series colours (see --chart-* in index.css and memphis.css). */
export const C1 = 'var(--chart-1)'
export const C2 = 'var(--chart-2)'
export const CDEL = 'var(--chart-del)'

/** An overview tile (the same as the dashboard's, so themes style it alike). */
export function StatTile({ label, value, sub, c }: { label: string; value: string; sub?: string; c: number }) {
  return (
    <div data-c={c} className="m-stat h-full rounded-xl bg-white p-4 ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
      <div className="m-stat-label text-xs font-medium text-zinc-500">{label}</div>
      <div className="m-stat-value mt-1 truncate text-2xl font-semibold tabular-nums">{value}</div>
      {sub && <div className="m-stat-sub relative z-10 mt-0.5 truncate text-xs text-zinc-500">{sub}</div>}
    </div>
  )
}

export function Legend({ items }: { items: { label: string; color: string }[] }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-500">
      {items.map((i) => (
        <span key={i.label} className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm" style={{ background: i.color }} />
          {i.label}
        </span>
      ))}
    </div>
  )
}

/** A chart heading with its legend on the right. */
export function ChartTitle({ children, legend }: { children: ReactNode; legend?: { label: string; color: string }[] }) {
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <div className="text-xs font-medium text-zinc-500">{children}</div>
      {legend && <Legend items={legend} />}
    </div>
  )
}

function Tip({ children, at, n }: { children: ReactNode; at: number; n: number }) {
  const f = (at + 0.5) / n
  return (
    <div
      className="m-chart-tip pointer-events-none absolute top-1 z-20 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs whitespace-nowrap text-white shadow-lg"
      style={{ left: `${f * 100}%`, transform: `translateX(${f < 0.2 ? '-10%' : f > 0.8 ? '-90%' : '-50%'})` }}
    >
      {children}
    </div>
  )
}

export interface Column {
  /** Shown under the column (null: none). */
  tick: string | null
  /** Stacked from the bottom. */
  parts: { value: number; color: string; name: string }[]
  /** The tooltip heading. */
  title: string
}

/** Stacked columns: messages per month, per hour and so on. Hover a column for its numbers. */
export function ColumnChart({ columns, height = 140 }: { columns: Column[]; height?: number }) {
  const [hover, setHover] = useState<number | null>(null)
  const totals = columns.map((c) => c.parts.reduce((n, p) => n + p.value, 0))
  const max = Math.max(1, ...totals)
  const n = columns.length
  const h = hover === null ? null : columns[hover]
  const centered = n <= 31
  return (
    <div className="pt-3.5">
      <div className="relative" style={{ height }} onMouseLeave={() => setHover(null)}>
        {/* Recessive guides at the top and the middle. */}
        <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-zinc-200 dark:border-zinc-800" />
        <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-zinc-200 dark:border-zinc-800" />
        <div className="pointer-events-none absolute top-0 left-0 -translate-y-full pb-0.5 text-[10px] text-zinc-400 tabular-nums">{fmtNum(max)}</div>
        <div className={cx('absolute inset-0 flex items-end border-b border-zinc-300 dark:border-zinc-700', n > 60 ? 'gap-px' : 'gap-0.5')}>
          {columns.map((c, i) => (
            <div key={i} className="flex h-full max-w-12 min-w-0 flex-1 cursor-default flex-col justify-end" onMouseEnter={() => setHover(i)}>
              <div className={cx('flex flex-col-reverse gap-px overflow-hidden rounded-t-[3px] transition-opacity', n <= 40 && 'm-chart-col', hover !== null && hover !== i && 'opacity-60')}>
                {c.parts.map((p) =>
                  p.value ? <div key={p.name} style={{ height: (p.value / max) * (height - 1), background: p.color }} /> : null,
                )}
              </div>
            </div>
          ))}
        </div>
        {h && hover !== null && (
          <Tip at={hover} n={n}>
            <div className="font-medium">{h.title}</div>
            {h.parts.map((p) => (
              <div key={p.name} className="flex items-center gap-1.5">
                <span className="size-2 rounded-sm" style={{ background: p.color }} />
                {p.name}: <span className="tabular-nums">{fmtNum(p.value)}</span>
              </div>
            ))}
            {h.parts.length > 1 && <div className="text-zinc-300">Total: {fmtNum(totals[hover]!)}</div>}
          </Tip>
        )}
      </div>
      <div className={cx('mt-1 flex text-[10px] text-zinc-400', n > 60 ? 'gap-px' : 'gap-0.5')}>
        {columns.map((c, i) => (
          <div key={i} className="relative h-3 max-w-12 min-w-0 flex-1">
            {c.tick && <span className={cx('absolute whitespace-nowrap', centered ? 'left-1/2 -translate-x-1/2' : 'left-0')}>{c.tick}</span>}
          </div>
        ))}
      </div>
    </div>
  )
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "Mar 2024" from "2024-03". */
export const monthName = (key: string) => `${MONTHS[Number(key.slice(5)) - 1]} ${key.slice(0, 4)}`
/** Ticks for a run of months: the year in January (and at the start), or every third month on a short run. */
export function monthTick(key: string, i: number, n: number): string | null {
  const m = Number(key.slice(5))
  if (n <= 6) return i === 0 || m === 1 ? `${MONTHS[m - 1]} ’${key.slice(2, 4)}` : MONTHS[m - 1]!
  if (n <= 24) return m % 3 === 1 || i === 0 ? `${MONTHS[m - 1]}${m === 1 || i === 0 ? ` ’${key.slice(2, 4)}` : ''}` : null
  const step = n > 120 ? 2 : 1
  return m === 1 && Number(key.slice(0, 4)) % step === 0 ? key.slice(0, 4) : i === 0 && m <= 9 ? key.slice(0, 4) : null
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** Messages by day of the week (rows, Sunday first) and hour (columns). Darker is more. */
export function Heatmap({ grid }: { grid: number[][] }) {
  const [hover, setHover] = useState<[number, number] | null>(null)
  const max = Math.max(1, ...grid.flat())
  // Monday first reads better in a week grid.
  const order = [1, 2, 3, 4, 5, 6, 0]
  const hv = hover ? grid[hover[0]]![hover[1]]! : 0
  return (
    <div className="relative" onMouseLeave={() => setHover(null)}>
      <div className="grid gap-0.5" style={{ gridTemplateColumns: '2.25rem repeat(24, minmax(0, 1fr))' }}>
        {order.map((d) => (
          <div key={d} className="contents">
            <div className="pr-1 text-[10px] leading-4 text-zinc-400">{WEEKDAYS[d]!.slice(0, 3)}</div>
            {grid[d]!.map((v, h) => (
              <div
                key={h}
                onMouseEnter={() => setHover([d, h])}
                className={cx('h-4 rounded-[3px]', hover?.[0] === d && hover[1] === h && 'ring-2 ring-zinc-900 dark:ring-white')}
                style={{ background: v ? `color-mix(in srgb, var(--chart-1) ${12 + Math.round((v / max) * 88)}%, var(--chart-empty))` : 'var(--chart-empty)' }}
              />
            ))}
          </div>
        ))}
        <div />
        {Array.from({ length: 24 }, (_, h) => (
          <div key={h} className="text-[10px] text-zinc-400">
            {h % 6 === 0 ? `${h}h` : ''}
          </div>
        ))}
      </div>
      <div className="mt-2 h-4 text-xs text-zinc-500">
        {hover ? (
          <>
            {WEEKDAYS[hover[0]]}s, {String(hover[1]).padStart(2, '0')}:00–{String((hover[1] + 1) % 24).padStart(2, '0')}:00: <span className="tabular-nums">{fmtNum(hv)}</span> messages
          </>
        ) : (
          'Point at a square for its count.'
        )}
      </div>
    </div>
  )
}

/** One count split between you and the other person, as a bar with both numbers. */
export function SplitBar({ label, you, them, themName, format = fmtNum }: { label: string; you: number; them: number; themName: string; format?: (n: number) => string }) {
  const total = you + them
  const pct = (n: number) => (total ? Math.round((n / total) * 100) : 0)
  return (
    <div className="text-sm">
      <div className="mb-1 flex items-baseline justify-between gap-3">
        <span className="font-medium">{label}</span>
        <span className="text-xs text-zinc-500 tabular-nums">{format(total)}</span>
      </div>
      <div className="m-split flex h-3 gap-0.5 overflow-hidden rounded-full bg-[var(--chart-empty)]" title={`You: ${format(you)} · ${themName}: ${format(them)}`}>
        {you > 0 && <div style={{ width: `${(you / Math.max(1, total)) * 100}%`, background: C2 }} />}
        {them > 0 && <div className="flex-1" style={{ background: C1 }} />}
      </div>
      <div className="mt-0.5 flex justify-between gap-3 text-xs text-zinc-500 tabular-nums">
        <span>
          You {format(you)} ({pct(you)}%)
        </span>
        <span className="truncate">
          {themName} {format(them)} ({pct(them)}%)
        </span>
      </div>
    </div>
  )
}

/** Horizontal bars, one row each, longest first as given. */
export function BarList({ rows, color = C1 }: { rows: { label: ReactNode; value: number; sub?: string; key: string }[]; color?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value))
  return (
    <ul className="space-y-1.5 text-sm">
      {rows.map((r) => (
        <li key={r.key} className="grid grid-cols-[minmax(0,9rem)_1fr_auto] items-center gap-3">
          <span className="truncate">{r.label}</span>
          <div className="h-2.5 overflow-hidden rounded-full bg-[var(--chart-empty)]">
            <div className="h-full rounded-full" style={{ width: `${(r.value / max) * 100}%`, background: color }} />
          </div>
          <span className="text-right text-xs text-zinc-500 tabular-nums">{r.sub ?? fmtNum(r.value)}</span>
        </li>
      ))}
    </ul>
  )
}

/** "45 s", "4 min", "2.5 h", "3 days". */
export function fmtWait(sec: number | null): string {
  if (sec === null) return '—'
  if (sec < 90) return `${Math.round(sec)} s`
  if (sec < 90 * 60) return `${Math.round(sec / 60)} min`
  if (sec < 48 * 3600) return `${(sec / 3600).toFixed(1).replace(/\.0$/, '')} h`
  return `${Math.round(sec / 86400)} days`
}

/** "3 years" / "5 months" / "12 days". */
export function fmtSpan(days: number): string {
  if (days >= 730) return `${(days / 365.25).toFixed(1)} years`
  if (days >= 60) return `${Math.round(days / 30.44)} months`
  return `${days} day${days === 1 ? '' : 's'}`
}

/** Talk time: "42 min" or "3.5 h". */
export function fmtTalk(sec: number): string {
  if (sec < 3600) return `${Math.round(sec / 60)} min`
  return `${(sec / 3600).toFixed(1).replace(/\.0$/, '')} h`
}
