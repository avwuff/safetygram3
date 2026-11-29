import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { mimeOf } from '../src/media/store.ts'
import { tempDir } from './helpers.ts'

describe('the type of a stored file', () => {
  const dir = tempDir()
  const file = (name: string, bytes: number[]) => {
    const p = path.join(dir, name)
    fs.writeFileSync(p, Buffer.from([...bytes, ...Array(16).fill(0)]))
    return p
  }

  it('is the recorded one, else from the extension, else from its first bytes', () => {
    expect(mimeOf(file('a.bin', [0xff, 0xd8, 0xff]), 'bin', 'image/png')).toBe('image/png')
    expect(mimeOf(file('b.jpg', [0, 0]), 'jpg', null)).toBe('image/jpeg')
    expect(mimeOf(file('c.bin', [0xff, 0xd8, 0xff, 0xe0]), 'bin', null)).toBe('image/jpeg')
    expect(mimeOf(file('d.bin', [0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]), 'bin', 'application/octet-stream')).toBe('image/webp')
    expect(mimeOf(file('e.bin', [1, 2, 3]), 'bin', null)).toBeNull()
  })
})
