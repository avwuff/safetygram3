import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react'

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

/** useState that survives leaving the page and coming back (for this browser tab). */
export function useRemembered<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => load(key, initial))
  const set = useCallback(
    (v: T) => {
      setValue(v)
      save(key, v)
    },
    [key],
  )
  return [value, set]
}

/** The scroll position `useRememberedScroll` kept under `key`. */
export const rememberedScroll = (key: string) => load<number>(`scroll.${key}`, 0)

/**
 * Keeps the scroll position of `ref` under `key` and puts it back once `ready`
 * (the content is there to scroll through).
 */
export function useRememberedScroll(key: string, ref: RefObject<HTMLElement | null>, ready: boolean) {
  const restored = useRef(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (restored.current || !ready || !el) return
    restored.current = true
    const top = rememberedScroll(key)
    if (top > 0) el.scrollTop = top
  }, [key, ref, ready])
  // A layout effect, so the listener is gone before the next page's content can move the scroll.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    let frame = 0
    const onScroll = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => restored.current && save(`scroll.${key}`, el.scrollTop))
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('scroll', onScroll)
    }
  }, [key, ref])
}
