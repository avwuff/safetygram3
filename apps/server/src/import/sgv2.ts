import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { ChatKind, ForwardDTO } from '@safetygram/shared'
import type { Document } from 'bson'
import type { MediaRef, MessageRecord, UserPatch } from '../ingest/types.ts'
import { contentParts } from '../telegram/normalize.ts'
import type * as Td from 'tdlib-types'
import { basicGroupIdToChatId, channelIdToChatId } from '../util.ts'
import { readBsonFile } from './bsonfile.ts'
import { findMongoDump } from './detect.ts'
import { type ImportContext, ImportFormatError, type ImportItem, type ImportReader, type ImportTarget } from './types.ts'
import { filesFingerprint, isFile, textFingerprint, userTimeline } from './util.ts'

/*
 * Safetygram v2 (2020-2024, mongoose + MongoDB, airgram = camelCase tdlib).
 * Collections: chats, chatnamesets, users, usernamesets, userinfos, messages,
 * files (+ GridFS bucket "files": files.files / files.chunks), options.
 * Message.content is the airgram message content as received (the original);
 * Message.edits[] holds later contents. Media bytes are in GridFS, linked
 * via File.gridfs; File.remoteId is tdlib's remote file id.
 */

interface V2Source {
  collection(name: string): AsyncGenerator<Document>
  count(name: string): Promise<number | null>
  /** Local path of a GridFS file's bytes, and whether it is a temp file to delete after use. */
  gridfsFile(id: unknown, ctx: ImportContext): Promise<{ path: string; temp: boolean } | null>
  /** Prepare GridFS access (a dump's chunks are extracted to scratch space). */
  prepare(ctx: ImportContext): AsyncGenerator<ImportItem>
  close(): Promise<void>
}

const oid = (v: unknown): string => (v && typeof v === 'object' && 'toHexString' in v ? (v as { toHexString(): string }).toHexString() : String(v ?? ''))
const num = (v: unknown): number | null => {
  const n = typeof v === 'object' && v !== null && 'toNumber' in v ? (v as { toNumber(): number }).toNumber() : typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) && n !== 0 ? n : null
}
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const ms = (v: unknown): number | null => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) || null : null)

// ------------------------------------------------------------- dump source

class DumpSource implements V2Source {
  private readonly dir: string
  private gridDir = ''
  constructor(dir: string) {
    this.dir = dir
  }
  private file(name: string): string | null {
    for (const f of [`${name}.bson`, `${name}.bson.gz`]) if (isFile(path.join(this.dir, f))) return path.join(this.dir, f)
    return null
  }
  files(): string[] {
    return ['messages', 'chats', 'users', 'files'].map((n) => this.file(n)).filter((f): f is string => f !== null)
  }
  async *collection(name: string): AsyncGenerator<Document> {
    const f = this.file(name)
    if (f) yield* readBsonFile(f)
  }
  async count(name: string): Promise<number | null> {
    // mongodump writes <name>.metadata.json without counts; estimate is not worth a full read.
    void name
    return null
  }
  async *prepare(ctx: ImportContext): AsyncGenerator<ImportItem> {
    const chunks = this.file('files.chunks')
    if (!chunks) return
    yield { t: 'phase', phase: 'Extracting media from GridFS' }
    const sizes = new Map<string, number>()
    for await (const f of this.collection('files.files')) {
      const id = oid(f._id)
      sizes.set(id, num(f.chunkSize) ?? 261120)
      const length = num(f.length)
      if (length !== null && length !== undefined) this.expected.set(id, { length, chunks: Math.ceil(length / (num(f.chunkSize) ?? 261120)) })
    }
    this.gridDir = path.join(ctx.tmpDir, 'gridfs')
    fs.mkdirSync(this.gridDir, { recursive: true })
    const fds = new Map<string, number>()
    try {
      for await (const c of readBsonFile(chunks, ctx.signal)) {
        const id = oid(c.files_id)
        const data = c.data as Buffer | undefined
        if (!data || !sizes.has(id)) continue
        let fd = fds.get(id)
        if (fd === undefined) {
          if (fds.size >= 64) {
            const [k, v] = fds.entries().next().value as [string, number]
            fs.closeSync(v)
            fds.delete(k)
          }
          const p = path.join(this.gridDir, id)
          fd = fs.openSync(p, fs.existsSync(p) ? 'r+' : 'w')
          fds.set(id, fd)
        }
        fs.writeSync(fd, data, 0, data.length, (num(c.n) ?? 0) * sizes.get(id)!)
        const seen = this.seen.get(id) ?? new Set<number>()
        seen.add(num(c.n) ?? 0)
        this.seen.set(id, seen)
      }
    } finally {
      for (const fd of fds.values()) fs.closeSync(fd)
    }
  }
  private readonly expected = new Map<string, { length: number; chunks: number }>()
  private readonly seen = new Map<string, Set<number>>()
  private warnedIncomplete = false

  async gridfsFile(id: unknown, ctx?: ImportContext): Promise<{ path: string; temp: boolean } | null> {
    if (!this.gridDir || !id) return null
    const key = oid(id)
    const p = path.join(this.gridDir, key)
    if (!isFile(p)) return null
    // A file with chunks missing (lost to damage or a repair) would be stored broken: treat it as missing.
    const want = this.expected.get(key)
    if (want && ((this.seen.get(key)?.size ?? 0) < want.chunks || fs.statSync(p).size !== want.length)) {
      if (!this.warnedIncomplete) {
        this.warnedIncomplete = true
        ctx?.warn('Some media files in this backup are incomplete (chunks missing from the dump) and were skipped')
      }
      return null
    }
    return { path: p, temp: false }
  }
  async close(): Promise<void> {}
}

// --------------------------------------------------------------- live mongo

class MongoSource implements V2Source {
  private client: import('mongodb').MongoClient
  private db: import('mongodb').Db
  private bucket: import('mongodb').GridFSBucket
  private n = 0
  constructor(client: import('mongodb').MongoClient, db: import('mongodb').Db, bucket: import('mongodb').GridFSBucket) {
    this.client = client
    this.db = db
    this.bucket = bucket
  }
  static async connect(uri: string, database?: string): Promise<MongoSource> {
    const { MongoClient, GridFSBucket } = await import('mongodb')
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000, readPreference: 'secondaryPreferred' })
    await client.connect()
    const db = client.db(database || undefined)
    const name = db.databaseName === 'test' && !database ? 'safetygram' : db.databaseName
    const real = client.db(name)
    const cols = await real.listCollections({}, { nameOnly: true }).toArray()
    if (!cols.some((c) => c.name === 'messages')) {
      await client.close()
      throw new ImportFormatError(`Database "${name}" has no messages collection`)
    }
    return new MongoSource(client, real, new GridFSBucket(real, { bucketName: 'files' }))
  }
  get name(): string {
    return this.db.databaseName
  }
  async *collection(name: string): AsyncGenerator<Document> {
    yield* this.db.collection(name).find({}).sort({ _id: 1 })
  }
  async count(name: string): Promise<number | null> {
    return this.db.collection(name).estimatedDocumentCount()
  }
  async *prepare(): AsyncGenerator<ImportItem> {}
  async gridfsFile(id: unknown, ctx: ImportContext): Promise<{ path: string; temp: boolean } | null> {
    if (!id) return null
    const p = path.join(ctx.tmpDir, `gridfs-${this.n++}`)
    try {
      await pipeline(this.bucket.openDownloadStream(id as import('mongodb').ObjectId), fs.createWriteStream(p))
      return { path: p, temp: true }
    } catch {
      fs.rmSync(p, { force: true })
      return null
    }
  }
  async close(): Promise<void> {
    await this.client.close()
  }
}

// ------------------------------------------------------------ conversion

/** airgram's camelCase objects → tdlib's snake_case (the `_` type tag is kept). */
export function snakeify(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(snakeify)
  if (!v || typeof v !== 'object' || v instanceof Date || Buffer.isBuffer(v)) return v
  if ('toHexString' in v || '_bsontype' in v) return v
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v)) out[k === '_' ? k : k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] = snakeify(val)
  return out
}

/** Patch 2020-era tdlib shapes so today's content parser understands them. */
function modernize(c: Record<string, unknown>): Td.MessageContent {
  if (c._ === 'messageSticker' && c.sticker && typeof c.sticker === 'object') {
    const s = c.sticker as Record<string, unknown>
    // Safetygram v2 replaced the sticker file with its remote part.
    if (s.sticker && (s.sticker as Record<string, unknown>)._ === 'remoteFile') s.sticker = { _: 'file', id: 0, size: 0, remote: s.sticker, local: {} }
    if (!s.format) s.format = { _: s.is_animated ? 'stickerFormatTgs' : 'stickerFormatWebp' }
  }
  // Voice chats were renamed video chats (tdlib 1.8).
  if (typeof c._ === 'string' && /^message(Invite)?VoiceChat/.test(c._)) c._ = c._.replace('VoiceChat', 'VideoChat')
  return c as unknown as Td.MessageContent
}

export function v2Content(content: unknown): { kind: string; text: string | null; media: MediaRef[]; extra: Record<string, unknown> | null } {
  const c = snakeify(content) as Record<string, unknown> | null
  if (!c || typeof c !== 'object' || typeof c._ !== 'string') return { kind: 'other', text: null, media: [], extra: null }
  try {
    const parts = contentParts(modernize(c))
    // tdlib file ids belong to the long-gone v2 session: never reuse them.
    return { ...parts, media: parts.media.map((m) => ({ ...m, tgFileId: null, localPath: null })) }
  } catch {
    return { kind: 'other', text: null, media: [], extra: { type: c._ } }
  }
}

const FILE_TYPE_KIND: Record<string, string> = {
  messagePhoto: 'photo',
  messageVideo: 'video',
  messageAnimation: 'animation',
  messageAudio: 'audio',
  messageDocument: 'document',
  messageSticker: 'sticker',
  messageVoiceNote: 'voice',
  messageVideoNote: 'video_note',
  chatPhoto: 'chat_photo',
}

function chatOf(c: Document, users: Map<string, Document>): { chatId: number; kind: ChatKind; peerUserId: number | null } | null {
  const id = num(c.id)
  if (!id) return null
  const type = String(c.type ?? '')
  if (type === 'chatTypePrivate' || type === 'chatTypeSecret') {
    const peer = num(users.get(oid(c.user))?.id) ?? (id > 0 ? id : null)
    return { chatId: id, kind: type === 'chatTypeSecret' ? 'secret' : 'private', peerUserId: peer }
  }
  if (type === 'chatTypeBasicGroup') return { chatId: num(c.basicGroupId) ? basicGroupIdToChatId(num(c.basicGroupId)!) : id, kind: 'basic_group', peerUserId: null }
  if (type === 'chatTypeSupergroup')
    return { chatId: num(c.supergroupId) ? channelIdToChatId(num(c.supergroupId)!) : id, kind: c.isChannel ? 'channel' : 'supergroup', peerUserId: null }
  return { chatId: id, kind: id > 0 ? 'private' : 'basic_group', peerUserId: id > 0 ? id : null }
}

export async function openSgV2(target: ImportTarget): Promise<ImportReader> {
  let src: V2Source
  let fingerprint: Buffer
  let label: string
  if (target.uri) {
    const m = await MongoSource.connect(target.uri, target.database)
    src = m
    fingerprint = textFingerprint('sg_v2', `${target.uri.replace(/\/\/[^@/]*@/, '//')}|${m.name}`)
    label = `Safetygram v2: MongoDB ${m.name}`
  } else if (target.path) {
    const dir = findMongoDump(isFile(target.path) ? path.dirname(target.path) : target.path)
    if (!dir) throw new ImportFormatError('No mongodump (messages.bson) found')
    const d = new DumpSource(dir)
    src = d
    fingerprint = await filesFingerprint('sg_v2', d.files())
    label = `Safetygram v2 dump: ${path.basename(dir)}`
  } else throw new ImportFormatError('Enter a mongodump folder or a mongodb:// URI')

  return {
    format: 'sg_v2',
    label,
    fingerprint,
    close: () => src.close(),
    async *items(ctx: ImportContext): AsyncGenerator<ImportItem> {
      let selfId: number | null = null
      for await (const o of src.collection('options')) {
        if (o.key === 'self.id' && num(o.value)) selfId = num(o.value)
      }
      if (selfId) yield { t: 'self', userId: selfId }
      selfId = selfId ?? ctx.accountUserId

      yield* src.prepare(ctx)

      yield { t: 'phase', phase: 'People' }
      const users = new Map<string, Document>()
      const people: { at: number; patch: UserPatch }[] = []
      for await (const u of src.collection('users')) {
        users.set(oid(u._id), u)
        const id = num(u.id)
        if (id) people.push({ at: ms(u.created) ?? 0, patch: { userId: id, phone: str(u.phoneNumber) ?? undefined, isContact: Boolean(u.isContact) } })
      }
      for await (const n of src.collection('usernamesets')) {
        const id = num(users.get(oid(n.user))?.id)
        if (id) people.push({ at: ms(n.created) ?? 0, patch: { userId: id, firstName: str(n.firstName) ?? '', lastName: str(n.lastName), username: str(n.username) } })
      }
      for await (const i of src.collection('userinfos')) {
        const id = num(users.get(oid(i.user))?.id)
        if (id) people.push({ at: ms(i.created) ?? 0, patch: { userId: id, bio: str(i.bio) } })
      }
      for (const p of userTimeline(people)) yield { t: 'user', ...p }

      yield { t: 'phase', phase: 'Chats' }
      const chats = new Map<string, { chatId: number; kind: ChatKind }>()
      for await (const c of src.collection('chats')) {
        const m = chatOf(c, users)
        if (!m) continue
        chats.set(oid(c._id), m)
        yield { t: 'chat', at: ms(c.created) ?? 0, rec: { chatId: m.chatId, kind: m.kind, peerUserId: m.peerUserId } }
      }
      for await (const n of src.collection('chatnamesets')) {
        const c = chats.get(oid(n.chat))
        if (!c || c.kind === 'private' || c.kind === 'secret') continue
        yield { t: 'chat', at: ms(n.created) ?? 0, rec: { chatId: c.chatId, kind: c.kind, title: str(n.name) } }
      }

      const filesByOid = new Map<string, Document>()
      const filesByRemote = new Map<string, Document>()
      for await (const f of src.collection('files')) {
        filesByOid.set(oid(f._id), f)
        if (str(f.remoteId)) filesByRemote.set(f.remoteId as string, f)
      }

      yield { t: 'phase', phase: 'Messages', total: await src.count('messages') }
      const senderOf = (from: unknown, fromType: unknown): number | null => {
        if (!from) return null
        if (fromType === 'User') return num(users.get(oid(from))?.id)
        const chat = chats.get(oid(from))
        if (chat && chat.chatId > 0) return chat.chatId
        return num(users.get(oid(from))?.id)
      }
      for await (const m of src.collection('messages')) {
        if (ctx.signal.aborted) return
        const chat = chats.get(oid(m.peer))
        const messageId = num(m.id)
        const dateMs = ms(m.createdAt)
        if (!chat || !messageId || !dateMs) continue
        const parts = v2Content(m.content)
        const media: MediaRef[] = parts.media
        const tempFiles: string[] = []
        const skipping = ctx.skipping()
        const attach = async (r: MediaRef, f: Document | undefined) => {
          if (!f) return
          r.size = r.size ?? num(f.size)
          if (skipping) return
          const got = await src.gridfsFile(f.gridfs, ctx)
          if (got) {
            r.localPath = got.path
            if (got.temp) tempFiles.push(got.path)
          }
        }
        const matched = new Set<string>()
        for (const r of media) {
          const f = r.tgRemoteId ? filesByRemote.get(r.tgRemoteId) : undefined
          if (f) matched.add(oid(f._id))
          await attach(r, f)
        }
        // Files the parser didn't place (older shapes): attach them by their recorded type.
        for (const fo of (m.contentFiles as unknown[] | undefined) ?? []) {
          const f = filesByOid.get(oid(fo))
          if (!f || matched.has(oid(f._id))) continue
          const hasMain = media.some((x) => x.role === 'main')
          const r: MediaRef = hasMain
            ? { role: 'thumbnail', kind: 'thumbnail', tgRemoteId: str(f.remoteId) }
            : { role: 'main', kind: FILE_TYPE_KIND[String(f.type)] ?? 'document', tgRemoteId: str(f.remoteId) }
          media.push(r)
          await attach(r, f)
        }

        const sender = senderOf(m.from, m.fromType)
        let forward: ForwardDTO | null = null
        const ft = str(m.forwardedType)
        if (ft) {
          const date = Math.floor((ms(m.forwardedDate) ?? 0) / 1000)
          if (ft.endsWith('OriginUser')) forward = { type: 'user', name: null, userId: num(users.get(oid(m.forwardedFrom))?.id) ?? undefined, date }
          else if (ft.endsWith('HiddenUser')) forward = { type: 'hidden_user', name: str(m.forwardedName), date }
          else if (ft.endsWith('Channel') || ft.endsWith('Chat'))
            forward = { type: ft.endsWith('Channel') ? 'channel' : 'chat', name: str(m.forwardedName), chatId: chats.get(oid(m.forwardedFrom))?.chatId, date }
          else forward = { type: 'unknown', name: str(m.forwardedName), date }
        }
        const reply = num(m.replyToMessageId)
        const extra = { ...(parts.extra ?? {}), ...(str(m.authorSignature) ? { author: m.authorSignature } : {}) }
        const rec: MessageRecord = {
          chatId: chat.chatId,
          messageId,
          date: Math.floor(dateMs / 1000),
          senderUserId: sender,
          senderChatId: !sender && chat.kind === 'channel' ? chat.chatId : null,
          isOutgoing: typeof m.isOutgoing === 'boolean' ? m.isOutgoing : selfId !== null && sender === selfId,
          kind: parts.kind,
          text: parts.text ?? str(m.text),
          replyTo: reply ? { chatId: chat.chatId, messageId: reply } : null,
          albumId: str(m.mediaAlbumId) && m.mediaAlbumId !== '0' ? String(m.mediaAlbumId) : null,
          forward,
          extra: Object.keys(extra).length ? extra : null,
          raw: m.content ?? null,
          media,
          deletedAt: m.deleted ? (ms(m.deletedAt) ?? dateMs) : null,
          deletedHow: 'imported',
        }
        const versions = ((m.edits as Document[] | undefined) ?? []).map((e) => ({ text: v2Content(e.newContent).text, at: ms(e.date) ?? dateMs }))
        yield { t: 'message', rec, versions, tempFiles }
      }
    },
  }
}
