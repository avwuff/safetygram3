import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { checkWritable } from '../src/preflight.ts'
import { tempDir } from './helpers.ts'

function cfgAt(dir: string) {
  const c = loadConfig({})
  return { ...c, dataDir: dir, mediaDir: path.join(dir, 'media'), dbFile: path.join(dir, 'safetygram.db') }
}

describe('preflight', () => {
  it('a fresh, writable data dir has no problems', () => {
    expect(checkWritable(cfgAt(tempDir()))).toEqual([])
  })

  it('reports a read-only file the app must write', () => {
    const dir = tempDir()
    const cfg = cfgAt(dir)
    fs.writeFileSync(cfg.dbFile, '')
    fs.chmodSync(cfg.dbFile, 0o444)
    try {
      const probs = checkWritable(cfg)
      expect(probs.map((p) => p.path)).toEqual([cfg.dbFile])
    } finally {
      fs.chmodSync(cfg.dbFile, 0o644)
    }
  })
})
