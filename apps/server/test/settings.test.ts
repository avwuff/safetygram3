import { describe, expect, it } from 'vitest'
import { SettingsStore } from '../src/settings.ts'
import { testDb } from './helpers.ts'

describe('SettingsStore', () => {
  it('tells listeners about each change, with the settings before and after, until they unsubscribe', () => {
    const s = new SettingsStore(testDb())
    const seen: [number, number][] = []
    const off = s.onGlobalChange((next, before) => seen.push([before.detection.reconcileIntervalHours, next.detection.reconcileIntervalHours]))
    const g = s.getGlobal()
    const start = g.detection.reconcileIntervalHours
    s.setGlobal({ ...g, detection: { ...g.detection, reconcileIntervalHours: 2 } })
    expect(seen).toEqual([[start, 2]])
    off()
    s.setGlobal({ ...g, detection: { ...g.detection, reconcileIntervalHours: 3 } })
    expect(seen).toHaveLength(1)
  })
})
