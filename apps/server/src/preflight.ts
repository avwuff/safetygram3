import fs from 'node:fs'
import path from 'node:path'
import type { Config } from './config.ts'
import type { Logger } from './log.ts'

export interface PathProblem {
  path: string
  owner: string | null
  problem: string
}

/** Folders and files the app writes to (those that exist, plus parents of those that don't). */
function writablePaths(cfg: Config): string[] {
  const out = [cfg.dataDir, cfg.mediaDir, path.join(cfg.mediaDir, '.tmp')]
  for (const f of [cfg.dbFile, `${cfg.dbFile}-wal`, `${cfg.dbFile}-shm`]) out.push(f)
  const tdlib = path.join(cfg.dataDir, 'tdlib')
  out.push(tdlib)
  // tdlib/<account>/{db,files} and one level below (tdlib's own subfolders).
  for (const acct of safeList(tdlib)) {
    const a = path.join(tdlib, acct)
    out.push(a)
    for (const sub of safeList(a)) {
      const s = path.join(a, sub)
      out.push(s)
      for (const sub2 of safeList(s)) out.push(path.join(s, sub2))
    }
  }
  // Media shard folders (ab/cd) — only the first level, to stay fast on big stores.
  for (const shard of safeList(cfg.mediaDir)) out.push(path.join(cfg.mediaDir, shard))
  return out
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return []
  }
}

/** Returns every path the app needs to write but can't. */
export function checkWritable(cfg: Config): PathProblem[] {
  const problems: PathProblem[] = []
  const seen = new Set<string>()
  for (const p of writablePaths(cfg)) {
    if (seen.has(p)) continue
    seen.add(p)
    let target = p
    if (!fs.existsSync(target)) {
      // Will be created: the nearest existing parent must be writable.
      while (!fs.existsSync(target) && path.dirname(target) !== target) target = path.dirname(target)
      if (seen.has(`parent:${target}`)) continue
      seen.add(`parent:${target}`)
    }
    try {
      fs.accessSync(target, fs.constants.W_OK)
    } catch {
      let owner: string | null = null
      try {
        const st = fs.statSync(target)
        owner = `${st.uid}:${st.gid}`
      } catch {}
      problems.push({ path: target, owner, problem: target === p ? 'not writable' : `not writable (needed to create ${p})` })
    }
  }
  return problems
}

export function runPreflight(cfg: Config, log: Logger): void {
  const uid = process.getuid?.()
  const gid = process.getgid?.()
  if (uid !== undefined) log.info({ uid, gid }, uid === 0 ? 'running as root' : `running as uid ${uid}:${gid}`)
  const problems = checkWritable(cfg)
  for (const p of problems) {
    log.error(
      { path: p.path, owner: p.owner, runningAs: uid !== undefined ? `${uid}:${gid}` : undefined },
      `${p.path} is ${p.problem} by Safetygram. Fix on the host with: sudo chown -R ${uid ?? 'PUID'}:${gid ?? 'PGID'} <that folder>, or restart the container so it can fix ownership itself.`,
    )
  }
}
