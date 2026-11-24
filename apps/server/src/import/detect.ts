import fs from 'node:fs'
import path from 'node:path'
import type { ImportFormat } from '@safetygram/shared'
import { isDir, isFile } from './util.ts'

function head(file: string, bytes = 4096): Buffer {
  const fd = fs.openSync(file, 'r')
  try {
    const b = Buffer.alloc(bytes)
    const n = fs.readSync(fd, b, 0, bytes, 0)
    return b.subarray(0, n)
  } finally {
    fs.closeSync(fd)
  }
}

export const isSqlite = (f: string): boolean => isFile(f) && head(f, 16).toString('latin1') === 'SQLite format 3\u0000'

const isBson = (name: string) => /\.bson(\.gz)?$/i.test(name)

/** Directory holding a mongodump of the Safetygram v2 database, if `dir` is or contains one. */
export function findMongoDump(dir: string, depth = 2): string | null {
  if (!isDir(dir)) return null
  const names = fs.readdirSync(dir)
  if (names.some((n) => /^messages\.bson(\.gz)?$/i.test(n))) return dir
  if (depth === 0) return null
  // mongodump writes <out>/<db>/<collection>.bson; prefer the "safetygram" database.
  const subs = names.filter((n) => isDir(path.join(dir, n))).sort((a, b) => (a === 'safetygram' ? -1 : b === 'safetygram' ? 1 : a.localeCompare(b)))
  for (const s of subs) {
    const found = findMongoDump(path.join(dir, s), depth - 1)
    if (found) return found
  }
  return null
}

/** A Safetygram v1 database in `dir` (or `dir` itself). */
export function findSqlite(p: string): string | null {
  if (isFile(p)) return isSqlite(p) ? p : null
  if (!isDir(p)) return null
  const dbs = fs
    .readdirSync(p)
    .filter((n) => /\.(db|sqlite3?)$/i.test(n))
    .map((n) => path.join(p, n))
    .filter(isSqlite)
  return dbs.find((f) => /safetygram/i.test(path.basename(f))) ?? dbs[0] ?? null
}

/** Directory of a Telegram Desktop HTML export (single chat or full account). */
export function isHtmlExportDir(dir: string): boolean {
  return isFile(path.join(dir, 'export_results.html')) || isFile(path.join(dir, 'messages.html'))
}

/** Guess a backup's format from its path. Returns null if unrecognized. */
export function detectFormat(p: string): ImportFormat | null {
  if (isFile(p)) {
    const name = path.basename(p).toLowerCase()
    if (name.endsWith('.json')) {
      const h = head(p, 64 * 1024).toString('utf8')
      return /"(messages|personal_information|chats)"\s*:/.test(h) ? 'tg_export_json' : null
    }
    if (name.endsWith('.html')) return 'tg_export_html'
    if (isBson(name)) return 'sg_v2'
    if (isSqlite(p)) return 'sg_v1'
    return null
  }
  if (!isDir(p)) return null
  if (isFile(path.join(p, 'result.json'))) return 'tg_export_json'
  if (isHtmlExportDir(p)) return 'tg_export_html'
  if (findMongoDump(p)) return 'sg_v2'
  if (findSqlite(p)) return 'sg_v1'
  return null
}

/** Backups inside the imports directory (up to three levels deep). */
export function scanCandidates(root: string): { path: string; format: ImportFormat; size: number | null; modifiedAt: number | null }[] {
  const out: { path: string; format: ImportFormat; size: number | null; modifiedAt: number | null }[] = []
  if (!isDir(root)) return out
  const visit = (dir: string, depth: number) => {
    let names: string[]
    try {
      names = fs.readdirSync(dir).sort()
    } catch {
      return
    }
    for (const n of names) {
      if (n.startsWith('.') || out.length >= 500) continue
      const full = path.join(dir, n)
      let st: fs.Stats
      try {
        st = fs.statSync(full)
      } catch {
        continue
      }
      // Only directories (and stray .db / .json files at the top) are backups.
      const fmt = st.isDirectory() || /\.(db|sqlite3?|json)$/i.test(n) ? safeDetect(full) : null
      if (fmt) {
        out.push({ path: path.relative(root, full).split(path.sep).join('/'), format: fmt, size: st.isFile() ? st.size : null, modifiedAt: st.mtimeMs })
        continue
      }
      if (st.isDirectory() && depth < 3) visit(full, depth + 1)
    }
  }
  visit(root, 1)
  return out
}

function safeDetect(p: string): ImportFormat | null {
  try {
    return detectFormat(p)
  } catch {
    return null
  }
}
