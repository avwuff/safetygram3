import { useSyncExternalStore } from 'react'

/** The look of the interface. Kept per browser; index.html applies it before the first paint. */
export type Theme = 'memphis' | 'classic'

const KEY = 'safetygram.theme'
const listeners = new Set<() => void>()

export function getTheme(): Theme {
  try {
    return localStorage.getItem(KEY) === 'classic' ? 'classic' : 'memphis'
  } catch {
    return 'memphis'
  }
}

export function setTheme(t: Theme) {
  try {
    localStorage.setItem(KEY, t)
  } catch {
    // Private mode and the like: it just won't be remembered.
  }
  document.documentElement.dataset.theme = t
  listeners.forEach((l) => l())
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function useTheme(): [Theme, (t: Theme) => void] {
  return [useSyncExternalStore(subscribe, getTheme), setTheme]
}
