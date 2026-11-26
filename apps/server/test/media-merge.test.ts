import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Queries } from '../src/api/queries.ts'
import { SYNTHETIC_CHAT_BASE } from '../src/import/util.ts'
import { Consolidator } from '../src/ingest/consolidate.ts'
import type { MediaRef, MessageRecord } from '../src/ingest/types.ts'
import { serverToTdMessageId as td } from '../src/util.ts'
import { importSource, tempDir, testServices } from './helpers.ts'

const PEER = 3003
const COPY = SYNTHETIC_CHAT_BASE - 77 // the chat a backup's import made up

function setup() {
  const svc = testServices()
  const live = svc.merge.liveSource(1)
  const backup = importSource(svc.db, 1, 'tg_export_html')
  svc.merge.observeUser(1, live, { userId: PEER, firstName: 'Carl' }, 1)
  svc.merge.observeChat(1, live, { chatId: PEER, kind: 'private', peerUserId: PEER }, 1)
  svc.merge.observeChat(1, backup, { chatId: COPY, kind: 'private', peerUserId: PEER }, 1)
  const files = tempDir('sg-files-')
  const msg = (chatId: number, n: number, media: MediaRef[]): MessageRecord => ({
    chatId,
    messageId: td(n),
    date: 1_600_000_000 + n,
    senderUserId: PEER,
    isOutgoing: false,
    kind: 'photo',
    text: null,
    replyTo: null,
    forward: null,
    extra: null,
    media,
  })
  /** Message n as the backup has it, its photo stored from the backup's file. */
  const imported = async (n: number) => {
    const file = path.join(files, `photo_${n}.jpg`)
    fs.writeFileSync(file, `photo ${n}`)
    const r = svc.merge.upsertMessage(1, backup, msg(COPY, n, [{ role: 'main', kind: 'photo', localPath: file }]))
    await svc.media.storeImported(r.links[0]!.mediaId, file)
    return r.links[0]!.mediaId
  }
  /** Message n as the live log has it: its photo was never downloaded. */
  const logged = (n: number) => svc.merge.upsertMessage(1, live, msg(PEER, n, [{ role: 'main', kind: 'photo', tgUniqueId: `live-${n}` }]))
  const shown = (n: number) => {
    const q = new Queries(svc.db, svc.dir, svc.settings)
    const m = q.messagePage(1, PEER, { limit: 200 }).messages.find((x) => x.messageId === td(n))!
    return m.media.find((x) => x.role === 'main')!
  }
  return { svc, imported, logged, shown, consolidate: new Consolidator(svc.db, svc.merge) }
}

describe('merging chats keeps media', () => {
  it("a message in both chats shows the backup's stored photo, not the copy that was never downloaded", async () => {
    const { svc, imported, logged, shown, consolidate } = setup()
    logged(1)
    const photo = await imported(1)
    const moved = await imported(2)
    consolidate.mergeChats(1, PEER, COPY)
    // The live copy (which keeps its Telegram ids) now has the backup's file.
    expect(shown(1)).toMatchObject({ state: 'stored' })
    expect(fs.readFileSync(svc.media.filePath(shown(1).id)!.path, 'utf8')).toBe('photo 1')
    expect(shown(1).id).not.toBe(photo)
    expect(svc.db.prepare('SELECT count(*) AS n FROM message_media WHERE media_id = ?').get(photo)).toEqual({ n: 0 })
    expect(shown(2)).toMatchObject({ id: moved, state: 'stored' })
  })

  it('repairs messages an earlier merge left showing the copy without the file', async () => {
    const { svc, imported, logged } = setup()
    const live = logged(1)
    const photo = await imported(1)
    // As merges used to leave it: the message has both attachments.
    svc.db.prepare("INSERT INTO message_media (message_rowid, media_id, role) VALUES (?, ?, 'main')").run(live.rowid, photo)
    const preview = svc.media.repair({ dryRun: true })
    expect(preview).toMatchObject({ relinked: 1, found: 0, missing: 0 })
    expect(svc.db.prepare('SELECT state FROM media WHERE id = ?').get(live.mediaIds[0])).toEqual({ state: 'pending' }) // a dry run changes nothing

    expect(svc.media.repair()).toMatchObject({ relinked: 1 })
    const q = (n: number) => new Queries(svc.db, svc.dir, svc.settings).messagePage(1, PEER, { limit: 9 }).messages.find((x) => x.messageId === td(n))!
    expect(q(1).media).toHaveLength(1)
    expect(q(1).media[0]).toMatchObject({ id: live.mediaIds[0], state: 'stored' })
    expect(svc.media.repair()).toMatchObject({ relinked: 0, found: 0 })
  })

  it('marks media stored again when its file is in the store, but not media a retention policy removed', async () => {
    const { svc, imported } = setup()
    const a = await imported(1)
    const b = await imported(2)
    svc.db.prepare("UPDATE media SET state = 'failed' WHERE id = ?").run(a)
    svc.db.prepare("UPDATE media SET state = 'purged' WHERE id = ?").run(b)
    expect(svc.media.repair()).toMatchObject({ found: 1 })
    expect(svc.db.prepare('SELECT id, state FROM media WHERE id IN (?, ?) ORDER BY id').all(a, b)).toEqual([
      { id: a, state: 'stored' },
      { id: b, state: 'purged' },
    ])
  })
})
