// The demo archive (demo/snapshot) still opens with today's migrations and holds
// what the screenshots and tests rely on. Regenerate it with `pnpm demo:seed`.
import { describe, expect, it } from 'vitest'
import { Queries } from '../src/api/queries.ts'
import { Directory } from '../src/directory.ts'
import { MediaStore } from '../src/media/store.ts'
import { scanOrphanMedia } from '../src/media/orphans.ts'
import { SettingsStore } from '../src/settings.ts'
import { demoDb } from './helpers.ts'

const MAYA = 201
const GROUP = -1001000001

describe('demo archive', () => {
  it('opens and has its chats, people, history and media', async () => {
    const { db, mediaDir } = demoDb()
    const q = new Queries(db, new Directory(db), new SettingsStore(db))
    const chats = q.chats({ accountId: 1, limit: 100 })
    expect(chats.length).toBeGreaterThanOrEqual(20)
    expect(q.chats({ wipedOnly: true }).map((c) => c.chatId)).toEqual([220])

    const maya = q.messagePage(1, MAYA, { limit: 50 }).messages
    expect(maya.map((m) => m.kind)).toEqual(expect.arrayContaining(['text', 'photo', 'call']))
    expect(maya.some((m) => m.editCount > 0)).toBe(true)
    expect(maya.some((m) => m.deletedAt !== null)).toBe(true)
    expect(q.user(MAYA)!.snapshots.length).toBeGreaterThan(1)

    const info = q.chatInfo(1, GROUP)!
    expect(info.titles.map((t) => t.title)).toEqual(['Hiking crew', 'Weekend Hikers', 'Weekend Hikers ⛰️'])
    expect(info.stats.withMedia).toBeGreaterThan(0)
    expect(info.stats.edited).toBeGreaterThan(0)

    // Every stored file is there, and nothing is left unused.
    const scan = await scanOrphanMedia(db, new MediaStore(mediaDir))
    expect([scan.rows.count, scan.stray.count]).toEqual([0, 0])
    db.close()
  })
})
