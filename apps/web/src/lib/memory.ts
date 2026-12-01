import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigationType } from 'react-router'

/**
 * A page's place (filters, scroll) is kept with the browser history entry: Back and
 * Forward find it again, while a new visit starts from the default. Within a page
 * that stays open, following a link carries the place along to the new entry, unless
 * the link says `state={{ fresh: true }}` (the sidebar does), which resets it.
 */

/** Session storage, ignoring a browser that refuses it. */
function load<T>(key: string, fallback: T): T {
  try {
    const raw = sessionStorage.getItem(`sg.mem.${key}`)
    return raw === null ? fallback : (JSON.parse(raw) as T)
  } catch {
    return fallback
  }
}
function save(key: string, value: unknown) {
  try {
    sessionStorage.setItem(`sg.mem.${key}`, JSON.stringify(value))
  } catch {}
}

/** Whether this visit asked to start from the page's default view. */
export const isFresh = (state: unknown) => !!(state as { fresh?: boolean } | null)?.fresh

/** useState kept with the current history entry. */
export function useHistoryState<T>(name: string, initial: T): [T, (v: T) => void] {
  const loc = useLocation()
  const nav = useNavigationType()
  const fresh = isFresh(loc.state)
  const [value, setValue] = useState<T>(() => (fresh ? initial : load(`${name}.${loc.key}`, initial)))
  const [entry, setEntry] = useState(loc.key)
  if (entry !== loc.key) {
    // Moved to another entry while open: reset, find what it had, or carry on.
    setEntry(loc.key)
    setValue(fresh ? initial : nav === 'POP' ? load(`${name}.${loc.key}`, value) : value)
  }
  useEffect(() => save(`${name}.${loc.key}`, value), [name, loc.key, value])
  return [value, setValue]
}

/** The scroll position of `ref`, kept with the current history entry; put back once `ready`. */
export function useHistoryScroll(name: string, ref: RefObject<HTMLElement | null>, ready: boolean) {
  const loc = useLocation()
  const nav = useNavigationType()
  const fresh = isFresh(loc.state)
  const key = `scroll.${name}.${loc.key}`
  const current = useRef(key)
  const restored = useRef(false)
  // First showing: put the entry's place back when there is something to scroll.
  useLayoutEffect(() => {
    const el = ref.current
    if (restored.current || !ready || !el) return
    restored.current = true
    const top = fresh ? 0 : load(current.current, 0)
    if (top > 0) el.scrollTop = top
  }, [ref, ready, fresh])
  // Another entry while open.
  useLayoutEffect(() => {
    const el = ref.current
    if (current.current === key) return
    current.current = key
    if (!el) return
    if (fresh) el.scrollTop = 0
    else if (nav === 'POP') el.scrollTop = load(key, el.scrollTop)
    save(key, el.scrollTop)
  }, [key, ref, fresh, nav])
  // A layout effect, so the listener is gone before the next page's content can move the scroll.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    let frame = 0
    const onScroll = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => restored.current && save(current.current, el.scrollTop))
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('scroll', onScroll)
    }
  }, [ref])
}

/** Where `useHistoryScroll` will put `name` back to on this entry (for a virtual list's first offset). */
export function useHistoryScrollStart(name: string) {
  const loc = useLocation()
  return isFresh(loc.state) ? 0 : load(`scroll.${name}.${loc.key}`, 0)
}
