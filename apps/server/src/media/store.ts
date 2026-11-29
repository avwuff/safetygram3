import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export interface StoredFile {
  sha256: Buffer
  size: number
  ext: string
}

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
  'application/x-tgsticker': 'tgs',
}

const EXT_MIME: Record<string, string> = {
  ...Object.fromEntries(Object.entries(MIME_EXT).map(([m, e]) => [e, m])),
  jpeg: 'image/jpeg',
  mp3: 'audio/mpeg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  txt: 'text/plain',
}

/** Known file signatures, for files stored without a type. */
const MAGIC: [number[], string, number?][] = [
  [[0xff, 0xd8, 0xff], 'image/jpeg'],
  [[0x89, 0x50, 0x4e, 0x47], 'image/png'],
  [[0x47, 0x49, 0x46, 0x38], 'image/gif'],
  [[0x57, 0x45, 0x42, 0x50], 'image/webp', 8],
  [[0x66, 0x74, 0x79, 0x70], 'video/mp4', 4],
  [[0x1a, 0x45, 0xdf, 0xa3], 'video/webm'],
  [[0x4f, 0x67, 0x67, 0x53], 'audio/ogg'],
  [[0x25, 0x50, 0x44, 0x46], 'application/pdf'],
]

/**
 * The type of a stored file: as recorded, else from its extension, else from
 * its first bytes (exports often don't say).
 */
export function mimeOf(file: string, ext: string, mime: string | null): string | null {
  if (mime && mime !== 'application/octet-stream') return mime
  if (EXT_MIME[ext]) return EXT_MIME[ext]
  let head: Buffer
  try {
    const fd = fs.openSync(file, 'r')
    try {
      head = Buffer.alloc(16)
      fs.readSync(fd, head, 0, 16, 0)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return mime
  }
  for (const [sig, type, at = 0] of MAGIC) if (sig.every((b, i) => head[at + i] === b)) return type
  return mime
}

/** The extension for a type (for naming downloads). */
export function extOfMime(mime: string | null): string | null {
  return (mime && MIME_EXT[mime]) || null
}

export function pickExt(opts: { fileName?: string | null; mime?: string | null; localPath?: string | null }): string {
  const fromName = (p?: string | null) => {
    const e = p ? path.extname(p).slice(1).toLowerCase() : ''
    return /^[a-z0-9]{1,8}$/.test(e) ? e : ''
  }
  return fromName(opts.fileName) || (opts.mime && MIME_EXT[opts.mime]) || fromName(opts.localPath) || 'bin'
}

/**
 * Content-addressed media store: files live at <root>/ab/cd/<sha256>.<ext>.
 * Identical bytes are stored once regardless of how many messages or sources
 * reference them.
 */
export class MediaStore {
  readonly root: string

  constructor(root: string) {
    this.root = root
    fs.mkdirSync(path.join(root, '.tmp'), { recursive: true })
  }

  pathFor(sha: Buffer | string, ext: string): string {
    const hex = typeof sha === 'string' ? sha : sha.toString('hex')
    return path.join(this.root, hex.slice(0, 2), hex.slice(2, 4), `${hex}.${ext}`)
  }

  exists(sha: Buffer, ext: string): boolean {
    return fs.existsSync(this.pathFor(sha, ext))
  }

  /** Copy a file into the store, hashing as it streams. The source is left untouched. */
  async putFile(src: string, ext: string): Promise<StoredFile> {
    const hash = crypto.createHash('sha256')
    let size = 0
    const tmp = path.join(this.root, '.tmp', `${process.pid}-${crypto.randomUUID()}`)
    const tap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk)
        size += chunk.length
        cb(null, chunk)
      },
    })
    try {
      await pipeline(fs.createReadStream(src), tap, fs.createWriteStream(tmp))
      const sha256 = hash.digest()
      const dest = this.pathFor(sha256, ext)
      if (fs.existsSync(dest)) {
        await fs.promises.rm(tmp, { force: true })
      } else {
        await fs.promises.mkdir(path.dirname(dest), { recursive: true })
        try {
          await fs.promises.rename(tmp, dest)
        } catch (e) {
          // A concurrent download of identical bytes won the race (EPERM/EEXIST on Windows).
          if (!fs.existsSync(dest)) throw e
          await fs.promises.rm(tmp, { force: true })
        }
      }
      return { sha256, size, ext }
    } catch (e) {
      await fs.promises.rm(tmp, { force: true })
      throw e
    }
  }

  async remove(sha: Buffer, ext: string): Promise<void> {
    await fs.promises.rm(this.pathFor(sha, ext), { force: true })
  }

  /** Total bytes on disk (walks the tree; used for stats, not hot paths). */
  async diskUsage(): Promise<number> {
    let total = 0
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[]
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) await walk(p)
        else total += (await fs.promises.stat(p)).size
      }
    }
    await walk(this.root)
    return total
  }
}
