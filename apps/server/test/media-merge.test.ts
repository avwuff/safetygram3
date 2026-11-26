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

describe('repairing one attachment', () => {
  const T0 = 1_609_495_200
  /** An HTML export of a chat with Carl: message n has photo n (left out of the export when `left` has n). */
  function writeExport(root: string, ids: number[], left: number[] = []) {
    const dir = path.join(root, 'DataExport_2021-02-01')
    fs.mkdirSync(path.join(dir, 'photos'), { recursive: true })
    const p = (x: number) => String(x).padStart(2, '0')
    const msgs = ids.map((n) => {
      const d = new Date((T0 + n * 60) * 1000)
      const stamp = `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:00 UTC+00:00`
      const media = left.includes(n)
        ? '<div class="media clearfix pull_left media_photo"><div class="body"><div class="title bold">Photo</div><div class="description status details">Not included, change data exporting settings to download.</div></div></div>'
        : `<a class="photo_wrap clearfix pull_left" href="photos/photo_${n}.jpg"><img class="photo" src="photos/photo_${n}_thumb.jpg" style="width: 260px; height: 195px"/></a>`
      if (!left.includes(n)) fs.writeFileSync(path.join(dir, 'photos', `photo_${n}.jpg`), `backup photo ${n}`)
      return `<div class="message default clearfix" id="message${n}"><div class="body">
        <div class="pull_right date details" title="${stamp}">x</div><div class="from_name">Carl</div>
        <div class="media_wrap clearfix">${media}</div></div></div>`
    })
    fs.writeFileSync(
      path.join(dir, 'messages.html'),
      `<!DOCTYPE html><html><body><div class="page_wrap"><div class="page_header"><div class="content"><div class="text bold">Carl</div></div></div>
       <div class="page_body chat_page"><div class="history">${msgs.join('\n')}</div></div></div></body></html>`,
    )
    return 'DataExport_2021-02-01'
  }

  async function setup2(left: number[] = []) {
    const base = testServices()
    const importsDir = tempDir('sg-imports-')
    const svc = { ...base, cfg: { ...base.cfg, importsDir } }
    // Known by another name, so the export's chat with "Carl" is imported as a chat of its own.
    svc.merge.observeUser(1, svc.merge.liveSource(1), { userId: PEER, firstName: 'Charles' }, 1)
    svc.merge.observeChat(1, svc.merge.liveSource(1), { chatId: PEER, kind: 'private', peerUserId: PEER }, 1)
    const { ImportManager } = await import('../src/import/manager.ts')
    const mgr = new ImportManager(svc)
    await mgr.start({ accountId: 1, path: writeExport(importsDir, [1, 2], left) })
    await mgr.idle()
    const { MediaLocator } = await import('../src/media/locate.ts')
    const { MediaStore } = await import('../src/media/store.ts')
    const locator = new MediaLocator({ db: svc.db, store: new MediaStore(svc.cfg.mediaDir), media: svc.media, dir: svc.dir, importsDir })
    const att = (n: number) =>
      svc.db
        .prepare('SELECT m.id AS rowid, mm.media_id AS media FROM messages m JOIN message_media mm ON mm.message_rowid = m.id WHERE m.message_id = ?')
        .get(td(n)) as { rowid: number; media: number }
    return { svc, locator, att }
  }

  it('copies the file again from the backup it came from', async () => {
    const { svc, locator, att } = await setup2()
    const a = att(1)
    expect(svc.db.prepare('SELECT state FROM media WHERE id = ?').get(a.media)).toEqual({ state: 'stored' })
    // As if the copy had been lost.
    svc.db.prepare("UPDATE media SET state = 'pending', sha256 = NULL, ext = NULL WHERE id = ?").run(a.media)
    const r = await locator.repair(a.media, a.rowid)
    expect(r).toMatchObject({ fixed: true, summary: 'Copied from the backup' })
    expect(fs.readFileSync(svc.media.filePath(a.media)!.path, 'utf8')).toBe('backup photo 1')
  })

  it('finds the file on another copy of the message', async () => {
    const { svc, locator } = await setup2()
    const live = svc.merge.upsertMessage(1, svc.merge.liveSource(1), {
      chatId: PEER,
      messageId: td(2),
      date: T0 + 120,
      senderUserId: PEER,
      isOutgoing: false,
      kind: 'photo',
      text: null,
      replyTo: null,
      forward: null,
      extra: null,
      media: [{ role: 'main', kind: 'photo', tgUniqueId: 'live-2' }],
    })
    const r = await locator.repair(live.mediaIds[0]!, live.rowid)
    expect(r).toMatchObject({ fixed: true, summary: 'Found in another copy of the message' })
    expect(fs.readFileSync(svc.media.filePath(live.mediaIds[0]!)!.path, 'utf8')).toBe('backup photo 2')

  })

  it("says why when the backup didn't include the file", async () => {
    const { locator, att } = await setup2([2])
    const a = att(2)
    const r = await locator.repair(a.media, a.rowid)
    expect(r.fixed).toBe(false)
    expect(r.steps.map((s) => s.result).join('\n')).toMatch(/didn't include its file/)
    expect(r.steps.at(-1)!.result).toMatch(/can’t be downloaded from Telegram/)
  })
})
