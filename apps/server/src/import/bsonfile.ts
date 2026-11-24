import fs from 'node:fs'
import zlib from 'node:zlib'
import { BSON, type Document } from 'bson'

/** Stream the documents of a mongodump .bson (or .bson.gz) file. */
export async function* readBsonFile(file: string, signal?: AbortSignal): AsyncGenerator<Document> {
  const raw = fs.createReadStream(file, { highWaterMark: 1024 * 1024 })
  const stream = file.endsWith('.gz') ? raw.pipe(zlib.createGunzip()) : raw
  let buf: Buffer = Buffer.alloc(0)
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      if (signal?.aborted) return
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      let off = 0
      while (buf.length - off >= 4) {
        const size = buf.readInt32LE(off)
        if (size < 5) throw new Error(`corrupt BSON in ${file} at byte ${off}`)
        if (buf.length - off < size) break
        yield BSON.deserialize(buf.subarray(off, off + size), { promoteBuffers: true })
        off += size
      }
      buf = off ? buf.subarray(off) : buf
    }
    if (buf.length) throw new Error(`truncated BSON file ${file}`)
  } finally {
    raw.destroy()
  }
}
