import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import Database from 'better-sqlite3'
import { BSON, ObjectId } from 'bson'

/*
 * Synthetic Safetygram v1 / v2 backups, written on the fly (binary formats).
 * All names, ids and bytes are made up.
 */

const M = 2 ** 20

export const V1_STICKER_REMOTE = 'CAADBAADsyntheticSticker01'
export const V1_PHOTO_REMOTE = 'AgADBAADsyntheticPhoto0001'

/** Safetygram v1: <dir>/safetygram.db + <dir>/thumbnails/<remoteId>.webp */
export function writeV1Backup(dir: string): string {
  fs.mkdirSync(path.join(dir, 'thumbnails'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'thumbnails', `${V1_STICKER_REMOTE}.webp`), 'v1-sticker-bytes')
  fs.writeFileSync(path.join(dir, 'thumbnails', 'unrelated.webp'), 'v1-unrelated')
  const file = path.join(dir, 'safetygram.db')
  const db = new Database(file)
  const ts = (iso: string) => `${iso.replace('T', ' ').replace('Z', '')} +00:00`
  db.exec(`
    CREATE TABLE chats (id INTEGER PRIMARY KEY, type TEXT, deletionCount INTEGER, userId INTEGER, basicGroupId INTEGER, supergroupId INTEGER, isChannel TINYINT(1), createdAt DATETIME, updatedAt DATETIME);
    CREATE TABLE chatnamesets (id INTEGER PRIMARY KEY AUTOINCREMENT, chatId INTEGER, hash VARCHAR(255), name TEXT, photo VARCHAR(255), createdAt DATETIME, updatedAt DATETIME);
    CREATE TABLE users (id INTEGER PRIMARY KEY, phoneNumber VARCHAR(255), isContact TINYINT(1), ignore TINYINT(1), createdAt DATETIME, updatedAt DATETIME);
    CREATE TABLE usernamesets (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER, firstName VARCHAR(255), lastName VARCHAR(255), username VARCHAR(255), hash VARCHAR(255), createdAt DATETIME, updatedAt DATETIME);
    CREATE TABLE userinfos (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER, bio TEXT, hash VARCHAR(255), createdAt DATETIME, updatedAt DATETIME);
    CREATE TABLE messages (id BIGINT PRIMARY KEY, chatId INTEGER, userId INTEGER, senderChatId INTEGER, isOutgoing TINYINT(1), replyToMessageId BIGINT, mediaAlbumId VARCHAR(255),
      isForwarded TINYINT(1), forwardType TEXT, fordwardName VARCHAR(255), forwardedUser INTEGER, forwardedChat INTEGER, forwardInfo VARCHAR(256),
      type TEXT, content VARCHAR(2048), deleted TINYINT(1), deletedAt DATETIME, hasEdits TINYINT(1), createdAt DATETIME, updatedAt DATETIME);
    CREATE TABLE messageedits (id INTEGER PRIMARY KEY AUTOINCREMENT, messageId BIGINT, content VARCHAR(2048), createdAt DATETIME, updatedAt DATETIME);
  `)
  const t0 = ts('2019-08-10T12:00:00.000Z')
  const t1 = ts('2019-09-01T00:00:00.000Z')
  db.prepare("INSERT INTO chats VALUES (2002, 'private', 0, 2002, NULL, NULL, 0, ?, ?)").run(t0, t0)
  db.prepare("INSERT INTO users VALUES (2002, '15550200', 1, 0, ?, ?)").run(t0, t0)
  const names = db.prepare('INSERT INTO usernamesets (userId, firstName, lastName, username, createdAt, updatedAt) VALUES (2002, ?, ?, ?, ?, ?)')
  names.run('Bobby', 'B', 'bobby_old', t0, t0)
  names.run('Bob', 'Builder', 'bob_b', t1, t1)
  db.prepare('INSERT INTO userinfos (userId, bio, createdAt, updatedAt) VALUES (2002, ?, ?, ?)').run('builder of things', t0, t0)
  const msg = db.prepare(
    `INSERT INTO messages (id, chatId, userId, isOutgoing, replyToMessageId, mediaAlbumId, isForwarded, forwardType, fordwardName, type, content, deleted, deletedAt, hasEdits, createdAt, updatedAt)
     VALUES (?, 2002, ?, ?, ?, '0', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  msg.run(1 * M, 2002, 0, null, 0, null, null, 'txt', JSON.stringify('v1 hello'), 0, null, 1, ts('2019-08-10T12:01:00.000Z'), t0)
  msg.run(2 * M, 1001, 1, 1 * M, 0, null, null, 'stk', JSON.stringify([V1_STICKER_REMOTE]), 0, null, 0, ts('2019-08-10T12:02:00.000Z'), t0)
  msg.run(3 * M, 2002, 0, null, 0, null, null, 'pic', JSON.stringify(['v1 caption', V1_PHOTO_REMOTE]), 1, ts('2019-08-11T00:00:00.000Z'), 0, ts('2019-08-10T12:03:00.000Z'), t0)
  msg.run(4 * M, 2002, 0, null, 1, 'messageForwardOriginHiddenUser', 'Hidden Person', 'txt', JSON.stringify('fwd v1'), 0, null, 0, ts('2019-08-10T12:04:00.000Z'), t0)
  msg.run(5 * M, 2002, 0, null, 0, null, null, 'ukn', JSON.stringify('messageVideo'), 0, null, 0, ts('2019-08-10T12:05:00.000Z'), t0)
  const te = ts('2019-08-10T12:10:00.000Z')
  db.prepare('INSERT INTO messageedits (messageId, content, createdAt, updatedAt) VALUES (?, ?, ?, ?)').run(1 * M, JSON.stringify('v1 hello (edited)'), te, te)
  db.close()
  return file
}

export const V2_PHOTO_BYTES = Buffer.concat([Buffer.alloc(300, 0x41), Buffer.alloc(200, 0x42)]) // spans 2 GridFS chunks
export const V2_CHUNK_SIZE = 256

/** Safetygram v2: a mongodump folder <dir>/safetygram/<collection>.bson[.gz] */
export function writeV2Dump(dir: string, opts: { gzip?: boolean; dropChunk?: boolean } = {}): string {
  const out = path.join(dir, 'safetygram')
  fs.mkdirSync(out, { recursive: true })
  const write = (name: string, docs: Record<string, unknown>[]) => {
    const buf = Buffer.concat(docs.map((doc) => Buffer.from(BSON.serialize(doc))))
    if (opts.gzip) fs.writeFileSync(path.join(out, `${name}.bson.gz`), zlib.gzipSync(buf))
    else fs.writeFileSync(path.join(out, `${name}.bson`), buf)
  }
  // Fixed ObjectIds keep the dump byte-identical between runs.
  let seq = 0
  const id = () => new ObjectId((++seq).toString(16).padStart(24, '0'))
  const d = (iso: string) => new Date(iso)
  const created = d('2020-03-01T00:00:00Z')
  const uSelf = id()
  const uBob = id()
  const cBob = id()
  const cSelf = id()
  const cGroup = id()
  const gridId = id()
  const fPhoto = id()
  write('options', [{ _id: id(), key: 'self.id', value: 1001 }])
  write('users', [
    { _id: uSelf, id: 1001, phoneNumber: '15550100', isContact: false, created },
    { _id: uBob, id: 2002, phoneNumber: '15550200', isContact: true, created },
  ])
  write('usernamesets', [{ _id: id(), user: uBob, created, firstName: 'Bob', lastName: 'Builder', username: 'bob_b' }])
  write('userinfos', [{ _id: id(), user: uBob, created, bio: 'v2 bio' }])
  write('chats', [
    { _id: cBob, id: 2002, type: 'chatTypePrivate', user: uBob, created },
    { _id: cSelf, id: 1001, type: 'chatTypePrivate', user: uSelf, created },
    { _id: cGroup, id: -1000000000777, type: 'chatTypeSupergroup', supergroupId: 777, isChannel: false, created },
  ])
  write('chatnamesets', [
    { _id: id(), chat: cGroup, created, name: 'Old Group Name', hash: 'a' },
    { _id: id(), chat: cGroup, created: d('2020-05-01T00:00:00Z'), name: 'New Group Name', hash: 'b' },
  ])
  const remote = (rid: string, uid: string) => ({ _: 'remoteFile', id: rid, uniqueId: uid, isUploadingActive: false, isUploadingCompleted: true, uploadedSize: 500 })
  const file = (fid: number, rid: string, uid: string) => ({
    _: 'file',
    id: fid,
    size: 500,
    expectedSize: 500,
    local: { _: 'localFile', path: '/old/path', isDownloadingCompleted: true },
    remote: remote(rid, uid),
  })
  write('files', [{ _id: fPhoto, size: 500, type: 'messagePhoto', remoteId: 'AgAD-v2-photo-big', gridfs: gridId, fileDate: d('2020-04-01T10:02:00Z'), created }])
  write('files.files', [{ _id: gridId, length: V2_PHOTO_BYTES.length, chunkSize: V2_CHUNK_SIZE, uploadDate: d('2020-04-01T10:02:01Z'), filename: 'photo.jpg' }])
  // Chunks deliberately out of order.
  write(
    'files.chunks',
    [
      { _id: id(), files_id: gridId, n: 1, data: V2_PHOTO_BYTES.subarray(V2_CHUNK_SIZE) },
      { _id: id(), files_id: gridId, n: 0, data: V2_PHOTO_BYTES.subarray(0, V2_CHUNK_SIZE) },
    ].filter((c) => !(opts.dropChunk && c.n === 1)),
  )
  const text = (t: string) => ({ _: 'messageText', text: { _: 'formattedText', text: t, entities: [] } })
  write('messages', [
    {
      _id: id(),
      id: 1 * M,
      peer: cBob,
      from: cBob,
      fromType: 'Chat',
      isOutgoing: false,
      content: text('v2 original'),
      text: 'v2 original',
      edits: [{ newContent: text('v2 edited'), date: d('2020-04-01T10:30:00Z') }],
      createdAt: d('2020-04-01T10:00:00Z'),
    },
    {
      _id: id(),
      id: 2 * M,
      peer: cBob,
      from: cSelf,
      fromType: 'Chat',
      isOutgoing: true,
      replyToMessageId: 1 * M,
      content: {
        _: 'messagePhoto',
        photo: {
          _: 'photo',
          hasStickers: false,
          sizes: [
            { _: 'photoSize', type: 's', photo: file(11, 'AgAD-v2-photo-small', 'AQAD-small'), width: 90, height: 60 },
            { _: 'photoSize', type: 'x', photo: file(12, 'AgAD-v2-photo-big', 'AQAD-big'), width: 800, height: 600 },
          ],
        },
        caption: { _: 'formattedText', text: 'v2 photo', entities: [] },
        isSecret: false,
      },
      contentFiles: [fPhoto],
      createdAt: d('2020-04-01T10:02:00Z'),
    },
    {
      _id: id(),
      id: 3 * M,
      peer: cBob,
      from: cBob,
      fromType: 'Chat',
      isOutgoing: false,
      content: text('v2 deleted later'),
      deleted: true,
      deletedAt: d('2020-04-02T00:00:00Z'),
      createdAt: d('2020-04-01T10:03:00Z'),
    },
    {
      _id: id(),
      id: 4 * M,
      peer: cGroup,
      from: uBob,
      fromType: 'User',
      isOutgoing: false,
      forwardedType: 'messageForwardOriginHiddenUser',
      forwardedName: 'Someone Hidden',
      forwardedDate: d('2020-03-30T00:00:00Z'),
      content: text('group hello'),
      createdAt: d('2020-04-01T11:00:00Z'),
    },
    {
      _id: id(),
      id: 5 * M,
      peer: cBob,
      from: cBob,
      fromType: 'Chat',
      isOutgoing: false,
      content: {
        _: 'messageSticker',
        sticker: {
          _: 'sticker',
          setId: '1',
          width: 512,
          height: 512,
          emoji: '🎉',
          isAnimated: false,
          isMask: false,
          sticker: remote('CAAD-v2-sticker', 'AgAD-v2-sticker-u'),
        },
      },
      createdAt: d('2020-04-01T11:05:00Z'),
    },
  ])
  return out
}
