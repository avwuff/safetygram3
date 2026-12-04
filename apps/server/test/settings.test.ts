import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_SETTINGS, resolvePolicy } from '@safetygram/shared'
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

describe('secret chats are not supported', () => {
  const policy = { logMessages: false, media: { download: false, kinds: [], maxSizeBytes: 0, retentionDays: null } }

  it('loads settings saved with a secret chat policy and drops it', () => {
    const db = testDb()
    const g = { ...DEFAULT_SETTINGS, policies: { ...DEFAULT_SETTINGS.policies, secret: policy } }
    db.prepare(`INSERT INTO settings (scope, key, value_json) VALUES (0, 'settings', ?)`).run(JSON.stringify(g))
    db.prepare(`INSERT INTO settings (scope, key, value_json) VALUES (1, 'account_settings', ?)`).run(JSON.stringify({ policies: { secret: policy, bot: policy } }))
    const s = new SettingsStore(db)
    expect(Object.keys(s.getGlobal().policies)).not.toContain('secret')
    expect(s.getAccount(1).policies).toEqual({ bot: policy })
  })

  it('applies the private chat rules to secret chats from older archives', () => {
    const custom = { ...DEFAULT_SETTINGS, policies: { ...DEFAULT_SETTINGS.policies, private: { ...policy, logMessages: true } } }
    expect(resolvePolicy('secret', custom, null, null)).toMatchObject({ logMessages: true, source: 'global' })
  })

  it('starts tdlib without secret chats and never sends a call or secret chat request', () => {
    const src = path.join(import.meta.dirname, '../src')
    const files = fs.readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))
    const code = files.map((f) => fs.readFileSync(path.join(src, f), 'utf8')).join('\n')
    expect(code).toMatch(/use_secret_chats: false/)
    expect(code).not.toMatch(/use_secret_chats: true/)
    for (const method of ['acceptCall', 'createCall', 'joinGroupCall', 'createNewSecretChat', 'sendCallSignalingData']) {
      expect(code).not.toContain(`'${method}'`)
    }
  })
})
