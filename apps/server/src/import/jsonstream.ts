import fs from 'node:fs'
import { parser } from 'stream-json'
import Assembler from 'stream-json/assembler.js'

export type JsonPath = (string | number)[]

interface Frame {
  arr: boolean
  key: string | number
  next: number
}

/**
 * Stream a (possibly huge) JSON file, yielding the values at the paths
 * `want(path)` accepts, fully assembled. Everything else is skipped without
 * being materialized, so memory stays flat however big the file is.
 */
export async function* selectJson(file: string, want: (path: JsonPath) => boolean, signal?: AbortSignal): AsyncGenerator<{ path: JsonPath; value: unknown }> {
  const stream = fs.createReadStream(file).pipe(parser.asStream({ streamValues: false, ignoreBOM: true } as never))
  const stack: Frame[] = []
  let pendingKey: string | null = null
  let asm: Assembler | null = null
  let asmPath: JsonPath = []
  try {
    for await (const tok of stream as AsyncIterable<{ name: string; value?: unknown }>) {
      if (signal?.aborted) return
      if (asm) {
        asm.consume(tok as never)
        if (asm.done) {
          yield { path: asmPath, value: asm.current }
          asm = null
        }
        continue
      }
      const name = tok.name
      if (name === 'keyValue') {
        pendingKey = tok.value as string
        continue
      }
      if (name === 'endObject' || name === 'endArray') {
        stack.pop()
        continue
      }
      // A value starts here: work out its path.
      const top = stack[stack.length - 1]
      let key: string | number | null = null
      if (top) {
        if (top.arr) key = top.next++
        else key = pendingKey
      }
      const pathHere: JsonPath = [...stack.slice(1).map((f) => f.key), ...(key === null ? [] : [key])]
      if (key !== null && want(pathHere)) {
        asm = new Assembler()
        asmPath = pathHere
        asm.consume(tok as never)
        if (asm.done) {
          yield { path: asmPath, value: asm.current }
          asm = null
        }
        continue
      }
      if (name === 'startObject' || name === 'startArray') stack.push({ arr: name === 'startArray', key: key ?? '$', next: 0 })
    }
  } finally {
    stream.destroy()
  }
}
