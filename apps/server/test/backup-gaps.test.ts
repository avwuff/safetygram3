import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ImportManager } from '../src/import/manager.ts'
import { GONE_FROM_BACKUP } from '../src/ingest/backup-gaps.ts'
import { serverToTdMessageId } from '../src/util.ts'
import { tempDir, testServices } from './helpers.ts'

const BOB = 2002
const T0 = 1_609_495_200 // 2021-01-01

/** A Telegram Desktop single-chat JSON export of Bob's chat holding these message ids (message n is dated T0 + n hours). */
function writeExport(root: string, folder: string, ids: number[]): string {
  const dir = path.join(root, folder)
  fs.mkdirSync(dir, { recursive: true })
  const messages = ids.map((n) => ({
    id: n,
    type: 'message',
    date: new Date((T0 + n * 3600) * 1000).toISOString().slice(0, 19),
    date_unixtime: String(T0 + n * 3600),
    from: n % 2 ? 'Bob Builder' : 'Alice Tester',
    from_id: n % 2 ? `user${BOB}` : 'user1001',
    text: `message ${n}`,
  }))
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ name: 'Bob Builder', type: 'personal_chat', id: BOB, messages }))
  return folder
}

function setup() {
  const base = testServices()
  const importsDir = tempDir('sg-gaps-')
  const svc = { ...base, cfg: { ...base.cfg, importsDir } }
  svc.db.prepare('UPDATE accounts SET tg_user_id = 1001 WHERE account_id = 1').run()
  svc.merge.observeUser(1, svc.merge.liveSource(1), { userId: 1001, firstName: 'Alice', lastName: 'Tester' }, 1_600_000_000_000)
  const mgr = new ImportManager(svc)
  const backup = async (folder: string, ids: number[]) => {
    const job = await mgr.start({ accountId: 1, path: writeExport(importsDir, folder, ids) })
    await mgr.idle()
    const done = mgr.get(job.id)!
    expect(done.state, done.error ?? '').toBe('done')
    return done
  }
  const state = () =>
    Object.fromEntries(
      (
        svc.db.prepare('SELECT message_id, deleted_how FROM messages WHERE account_id = 1 AND chat_id = ? ORDER BY message_id').all(BOB) as {
          message_id: number
          deleted_how: string | null
        }[]
      ).map((r) => [r.message_id / 2 ** 20, r.deleted_how]),
    )
  const deletedCount = () => (svc.db.prepare('SELECT deleted_count AS n FROM chats WHERE account_id = 1 AND chat_id = ?').get(BOB) as { n: number }).n
  return { svc, mgr, backup, state, deletedCount }
}

describe('comparing backups of the same chat', () => {
  it('a message in an earlier backup but missing from a later one is marked deleted', async () => {
    const { backup, state, deletedCount, svc } = setup()
    await backup('ChatExport_2021-01-01', [1, 2, 3, 4, 5])
    expect(deletedCount()).toBe(0)
    const later = await backup('ChatExport_2021-02-01', [1, 2, 4, 5, 6, 7])
    expect(state()).toEqual({ 1: null, 2: null, 3: GONE_FROM_BACKUP, 4: null, 5: null, 6: null, 7: null })
    expect(deletedCount()).toBe(1)
    expect(later.progress!.counts.deletions).toBe(1)
    expect(later.progress!.warnings.join(' ')).toContain('missing from this backup')
    // Deleted no later than the later backup was made (the date in its folder name).
    const row = svc.db.prepare('SELECT deleted_at FROM messages WHERE message_id = ?').get(serverToTdMessageId(3)) as { deleted_at: number }
    expect(row.deleted_at).toBe(Date.UTC(2021, 1, 1))
  })

  it('works when the backups are imported newest first', async () => {
    const { backup, state } = setup()
    await backup('ChatExport_2021-02-01', [1, 2, 4, 5, 6, 7])
    await backup('ChatExport_2021-01-01', [1, 2, 3, 4, 5])
    expect(state()[3]).toBe(GONE_FROM_BACKUP)
    expect(Object.values(state()).filter(Boolean)).toHaveLength(1)
  })

  it('only within the dates a later backup covers (an export can be limited to a date range)', async () => {
    const { backup, state } = setup()
    await backup('ChatExport_2021-01-01', [1, 2, 3, 4, 5])
    await backup('ChatExport_2021-02-01', [4, 5, 6, 7])
    expect(Object.values(state()).filter(Boolean)).toEqual([])
  })

  it('a still later backup that has the message again clears the mark', async () => {
    const { backup, state, deletedCount } = setup()
    await backup('ChatExport_2021-01-01', [1, 2, 3, 4, 5])
    await backup('ChatExport_2021-02-01', [1, 2, 4, 5, 6, 7])
    const third = await backup('ChatExport_2021-03-01', [1, 2, 3, 4, 5, 6, 7, 8])
    expect(state()[3]).toBeNull()
    expect(deletedCount()).toBe(0)
    expect(third.progress!.warnings.join(' ')).toContain('no longer marked deleted')
  })

  it('a deletion seen for real replaces the inferred one and is never cleared', async () => {
    const { backup, state, svc } = setup()
    await backup('ChatExport_2021-01-01', [1, 2, 3, 4, 5])
    await backup('ChatExport_2021-02-01', [1, 2, 4, 5, 6, 7])
    svc.merge.markDeleted(1, BOB, [serverToTdMessageId(3)], 'live_event', Date.UTC(2021, 0, 15))
    expect(state()[3]).toBe('live_event')
    await backup('ChatExport_2021-03-01', [1, 2, 3, 4, 5, 6, 7, 8])
    expect(state()[3]).toBe('live_event')
  })

  it('backups imported before this existed are compared once at startup', async () => {
    const { backup, state, svc } = setup()
    await backup('ChatExport_2021-01-01', [1, 2, 3, 4, 5])
    await backup('ChatExport_2021-02-01', [1, 2, 4, 5, 6, 7])
    // As an older version left it.
    svc.db.prepare('UPDATE messages SET deleted_at = NULL, deleted_how = NULL').run()
    svc.db.prepare('UPDATE sources SET taken_at = NULL').run()
    await new ImportManager(svc).recheckOldBackups() // a fresh start
    expect(state()[3]).toBe(GONE_FROM_BACKUP)
    expect((svc.db.prepare('SELECT count(*) AS n FROM sources WHERE taken_at IS NULL AND kind = ?').get('tg_export_json') as { n: number }).n).toBe(0)
  })
})
