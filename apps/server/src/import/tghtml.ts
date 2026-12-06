import fs from 'node:fs'
import path from 'node:path'
import type { ChatKind, ForwardDTO } from '@safetygram/shared'
import { type HTMLElement, parse } from 'node-html-parser'
import { callFromExportStatus } from '../ingest/calls.ts'
import type { MediaRef, MessageRecord } from '../ingest/types.ts'
import { isSyntheticChat, isSyntheticUser } from '../ingest/consolidate.ts'
import { normalizeName, serverToTdMessageId } from '../util.ts'
import { type MessageSample, matchChatByMessages } from './chat-match.ts'
import { NameIndex } from './name-match.ts'
import { isHtmlExportDir } from './detect.ts'
import { type ImportContext, ImportFormatError, type ImportItem, type ImportReader, type ImportTarget } from './types.ts'
import { filesFingerprint, isDir, isFile, namePatch, resolveExportFile, splitName, syntheticChatId, syntheticUserId } from './util.ts'

/* Telegram Desktop export in HTML: chats/chat_NNN/messages*.html (or one chat folder). */

export interface HtmlMessage {
  serverId: number
  service: boolean
  /** Sender display name (inherited from the previous message for "joined" ones). */
  from: string | null
  /**
   * The sender's avatar as drawn on this message: "userpicN" (Telegram's colour
   * for a user without a photo, derived from the user id, so it stays the same
   * across name changes) or "photo:<src>". Null on joined messages (no avatar).
   */
  pic: string | null
  /** unix seconds */
  date: number | null
  text: string | null
  kind: string
  /** The link to the message's file as the export gives it (null: none, e.g. "not included"). */
  mediaHref?: string | null
  media: MediaRef[]
  replyTo: number | null
  forwardedFrom: string | null
  extra: Record<string, unknown> | null
}

/** "15.03.2021 12:34:56 UTC+01:00" (zone optional: then local time) → unix seconds. */
export function parseHtmlDate(title: string | undefined | null): number | null {
  const m = title ? /(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})(?: UTC([+-])(\d{2}):?(\d{2}))?/.exec(title) : null
  if (!m) return null
  const [, d, mo, y, h, mi, s, sign, oh, om] = m
  if (sign) {
    const utc = Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +s!)
    const off = (+oh! * 60 + +om!) * 60_000 * (sign === '+' ? 1 : -1)
    return Math.floor((utc - off) / 1000)
  }
  return Math.floor(new Date(+y!, +mo! - 1, +d!, +h!, +mi!, +s!).getTime() / 1000)
}

const children = (el: HTMLElement | null | undefined): HTMLElement[] =>
  el ? (el.childNodes.filter((n) => (n as HTMLElement).tagName !== undefined && (n as HTMLElement).tagName !== null) as HTMLElement[]) : []
const child = (el: HTMLElement | null | undefined, cls: string): HTMLElement | null => children(el).find((c) => c.classList.contains(cls)) ?? null
const has = (el: HTMLElement, ...cls: string[]) => cls.every((c) => el.classList.contains(c))

/** Text of an element with <br> as newlines and entities decoded. */
function richText(el: HTMLElement | null): string | null {
  if (!el) return null
  const t = parse(el.innerHTML.replace(/<br\s*\/?>/gi, '\n')).text.replace(/^\s+|\s+$/g, '')
  return t || null
}

/**
 * "Alice via @gif": Alice sent it through an inline bot. The sender is Alice;
 * the bot is kept apart (as the JSON export's via_bot).
 */
export function splitViaBot(name: string | null): { name: string | null; viaBot: string | null } {
  const m = name ? /^(.*\S)\s+via\s+(@[A-Za-z0-9_]+)$/s.exec(name) : null
  return m ? { name: m[1]!, viaBot: m[2]! } : { name, viaBot: null }
}

const MEDIA_CLASSES: [RegExp, string][] = [
  [/voice/, 'voice'],
  [/audio/, 'audio'],
  [/video_message|round/, 'video_note'],
  [/animated|gif/, 'animation'],
  [/video/, 'video'],
  [/sticker/, 'sticker'],
  [/photo/, 'photo'],
  [/contact/, 'contact'],
  [/location|venue/, 'location'],
  [/poll/, 'poll'],
  [/call/, 'call'],
  [/game|invoice/, 'other'],
  [/file/, 'document'],
]

function mediaKindOf(el: HTMLElement): string | null {
  const cls = el.classList.toString()
  for (const [re, k] of MEDIA_CLASSES) if (re.test(cls)) return k
  return null
}

/** The message's own avatar (not a forwarded message's, which sits inside the body). */
function userpicOf(el: HTMLElement): string | null {
  const wrap = child(el, 'userpic_wrap')
  if (!wrap) return null
  const pic = wrap.querySelector('.userpic') ?? wrap.querySelector('img')
  if (!pic) return null
  const colour = /\buserpic(\d+)\b/.exec(pic.classList.toString())
  if (colour) return `userpic${colour[1]}`
  const src = (pic.tagName === 'IMG' ? pic : pic.querySelector('img'))?.getAttribute('src')
  return src ? `photo:${src}` : null
}

export interface Attribution {
  /** Display names that are the account owner. */
  owners: Set<string>
  /** Display names that are the private chat's peer. */
  peers: Set<string>
  rule: 'userpic' | 'name' | 'two-names' | null
}

/**
 * Who is who in one exported chat, from its title and its senders (display
 * name → avatars seen on their messages). An HTML export has no user ids, and
 * the owner's name in it is whatever it was at export time, so:
 *  1. userpic: a private chat is titled after the peer. If exactly two avatars
 *     occur, the title's sender has one of them and every name has exactly one,
 *     names with the other avatar are the owner (renames included) and names
 *     sharing the peer's avatar are the peer.
 *  2. name: a sender named like the account is the owner.
 *  3. two-names: two senders, one named like the chat: the other is the owner.
 */
export function attributeSenders(title: string, senders: Map<string, Set<string>>, selfName: string | null): Attribution {
  const peerPics = senders.get(title)
  if (peerPics?.size === 1) {
    const peerPic = [...peerPics][0]!
    const all = new Set([...senders.values()].flatMap((s) => [...s]))
    const single = [...senders.values()].every((s) => s.size === 1)
    if (all.size === 2 && single) {
      const owners = new Set([...senders].filter(([, s]) => !s.has(peerPic)).map(([n]) => n))
      const peers = new Set([...senders].filter(([, s]) => s.has(peerPic)).map(([n]) => n))
      if (!selfName || !peers.has(selfName)) return { owners, peers, rule: 'userpic' }
    }
  }
  const peers = new Set(senders.has(title) ? [title] : [])
  if (selfName && senders.has(selfName) && selfName !== title) return { owners: new Set([selfName]), peers, rule: 'name' }
  if (senders.size === 2 && senders.has(title)) return { owners: new Set([...senders.keys()].filter((n) => n !== title)), peers, rule: 'two-names' }
  return { owners: new Set(), peers, rule: null }
}

/**
 * A "changed group photo" service message links the new photo (in a userpic
 * box); "removed group photo" has none. Typed like the JSON export's actions so
 * the chat's icon history finds them.
 */
function servicePhoto(el: HTMLElement, text: string | null, baseDir: string): { media: MediaRef[]; extra: Record<string, unknown> | null } {
  const href = el.querySelector('.userpic_wrap a[href]')?.getAttribute('href') ?? null
  if (href && !/^https?:/i.test(href) && /\.(jpe?g|png|webp)$/i.test(href)) {
    return { media: [{ role: 'main', kind: 'chat_photo', localPath: resolveExportFile(baseDir, href), mime: 'image/jpeg' }], extra: { type: 'edit_group_photo' } }
  }
  if (text && /\b(removed|deleted) (the )?(group|channel) photo\b|\b(group|channel) photo (was )?removed\b/i.test(text)) return { media: [], extra: { type: 'delete_group_photo' } }
  // Changed, but the export left the file out.
  if (text && /\b(changed|updated) (the )?(group|channel) photo\b|\b(group|channel) photo (was )?(changed|updated)\b/i.test(text)) return { media: [], extra: { type: 'edit_group_photo' } }
  return { media: [], extra: null }
}

/** Parse one messages*.html page. `prevFrom` carries the sender across pages for joined messages. */
export function parseHtmlPage(html: string, baseDir: string, prevFrom: string | null = null): { title: string | null; messages: HtmlMessage[]; lastFrom: string | null } {
  const root = parse(html, { blockTextElements: { script: false, style: false } })
  const title = root.querySelector('.page_header .text.bold')?.text.trim() || null
  const out: HtmlMessage[] = []
  let lastFrom = prevFrom
  let lastDate: number | null = null
  for (const el of root.querySelectorAll('div.message')) {
    const idm = /^message(-?\d+)$/.exec(el.id ?? '')
    if (!idm) continue
    const serverId = Number(idm[1])
    if (serverId <= 0) continue // date separators
    if (has(el, 'service')) {
      const text = richText(el.querySelector('.body.details') ?? el.querySelector('.body'))
      out.push({ serverId, service: true, from: null, pic: null, date: lastDate, text, kind: 'service', replyTo: null, forwardedFrom: null, ...servicePhoto(el, text, baseDir) })
      continue
    }
    const body = child(el, 'body')
    if (!body) continue
    const dateEl = children(body).find((c) => has(c, 'date', 'details'))
    const date = parseHtmlDate(dateEl?.getAttribute('title'))
    if (date !== null) lastDate = date
    const fromEl = child(body, 'from_name')
    let viaBot: string | null = null
    if (fromEl) ({ name: lastFrom, viaBot } = splitViaBot(richText(fromEl)))
    else if (!has(el, 'joined')) lastFrom = null
    let content: HTMLElement = body
    let forwardedFrom: string | null = null
    const fwd = children(body).find((c) => has(c, 'forwarded', 'body'))
    if (fwd) {
      const fn = child(fwd, 'from_name')
      forwardedFrom = fn ? splitViaBot(fn.childNodes.find((n) => (n as HTMLElement).tagName === undefined || (n as HTMLElement).tagName === null)?.text.trim() ?? richText(fn)).name : null
      content = fwd
    }
    const replyA = child(body, 'reply_to')?.querySelector('a')
    const replyM = replyA ? /go_to_message(\d+)/.exec(replyA.getAttribute('href') ?? '') ?? /GoToMessage\((\d+)\)/.exec(replyA.getAttribute('onclick') ?? '') : null
    let text = richText(child(content, 'text'))
    let kind = 'text'
    const media: MediaRef[] = []
    let mediaHref: string | null = null
    let extra: Record<string, unknown> | null = null
    const wrap = child(content, 'media_wrap')
    if (wrap) {
      const a = wrap.querySelector('a[href]')
      const box = a ?? wrap.querySelector('.media') ?? children(wrap)[0] ?? null
      const k = box ? mediaKindOf(box) ?? (box.querySelector('.media') ? mediaKindOf(box.querySelector('.media')!) : null) : null
      if (k) {
        kind = k
        if (k === 'call') {
          // "Outgoing call (42 seconds)": what is known goes in extra; a call has no text (as from any other source).
          const callBox = wrap.querySelector('.media_call') ?? wrap
          extra = { ...callFromExportStatus(richText(callBox.querySelector('.status')) ?? richText(callBox.querySelector('.description')), /video/.test(callBox.classList.toString())) }
          text = null
        } else if (['contact', 'location', 'poll', 'other'].includes(k)) {
          const desc = richText(wrap.querySelector('.description')) ?? richText(wrap.querySelector('.title'))
          if (!text) text = desc
          extra = { type: k }
        } else {
          const href = a?.getAttribute('href') ?? null
          mediaHref = href
          // Animated and video stickers come as a plain file block titled "Sticker", from the stickers folder.
          if (k !== 'sticker' && ((href && /(^|[\\/])stickers[\\/]/.test(href)) || richText(wrap.querySelector('.title')) === 'Sticker')) kind = 'sticker'
          const img = a?.querySelector('img')
          const style = img?.getAttribute('style') ?? ''
          const w = /width:\s*(\d+)px/.exec(style)
          const h = /height:\s*(\d+)px/.exec(style)
          media.push({
            role: 'main',
            kind,
            localPath: href && !/^https?:/i.test(href) ? resolveExportFile(baseDir, href) : null,
            fileName: k === 'document' || k === 'audio' ? (richText(wrap.querySelector('.title')) ?? null) : null,
            width: w ? Number(w[1]) : null,
            height: h ? Number(h[1]) : null,
          })
        }
      }
    }
    if (viaBot) extra = { ...extra, viaBot }
    out.push({
      serverId,
      service: false,
      from: lastFrom,
      pic: fromEl ? userpicOf(el) : null,
      date,
      text,
      kind,
      media,
      mediaHref,
      replyTo: replyM ? Number(replyM[1]) : null,
      forwardedFrom,
      extra,
    })
  }
  return { title, messages: out, lastFrom }
}

/** Chat folders in an export (each holds messages.html, messages2.html, ...). */
export function chatDirs(root: string): string[] {
  if (isFile(path.join(root, 'messages.html'))) return [root]
  const chats = path.join(root, 'chats')
  if (!isDir(chats)) return []
  return fs
    .readdirSync(chats)
    .map((n) => path.join(chats, n))
    .filter((d) => isFile(path.join(d, 'messages.html')))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
}

export function pages(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((n) => /^messages\d*\.html$/.test(n))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((n) => path.join(dir, n))
}

/** A chat's type as the export's chat list gives it. */
export type ListedType = 'private' | 'bot' | 'group' | 'channel'

function listedType(label: string): ListedType | null {
  const l = label.trim().toLowerCase()
  if (l === 'private') return 'private'
  if (l === 'bot') return 'bot'
  if (l.includes('channel')) return 'channel'
  if (l.includes('group')) return 'group'
  return null // e.g. "saved messages": left to the guess from the messages
}

/**
 * Chat folder name (chat_0001) → type, from the export's chat lists
 * (lists/chats.html, lists/left_chats.html). Empty for a one-chat export,
 * which has no lists.
 */
export function listedChatTypes(root: string): Map<string, ListedType> {
  const out = new Map<string, ListedType>()
  for (const name of ['chats.html', 'left_chats.html']) {
    const file = path.join(root, 'lists', name)
    if (!isFile(file)) continue
    for (const a of parse(fs.readFileSync(file, 'utf8')).querySelectorAll('a.entry')) {
      const dir = /(?:^|\/)chats\/([^/]+)\/messages\d*\.html/.exec(a.getAttribute('href') ?? '')?.[1]
      const type = listedType(a.querySelector('.info')?.text ?? '')
      if (dir && type) out.set(dir, type)
    }
  }
  return out
}

/** A chat title that doesn't identify anyone ("Deleted Account", or none). */
export function isNamelessTitle(name: string): boolean {
  const n = name.trim().toLowerCase()
  return n === '' || n === 'deleted account'
}

export async function openTgHtml(target: ImportTarget): Promise<ImportReader> {
  if (!target.path) throw new ImportFormatError('A Telegram export is imported from a path')
  const root = isFile(target.path) ? path.dirname(target.path) : target.path
  if (!isHtmlExportDir(root)) throw new ImportFormatError('No messages.html or export_results.html found')
  const dirs = chatDirs(root)
  if (dirs.length === 0) throw new ImportFormatError('The export contains no chats')
  const files = dirs.flatMap(pages)
  const fingerprint = await filesFingerprint('tg_export_html', files)
  const exportedAt = Math.floor(fs.statSync(files[0]!).mtimeMs)
  const firstTitle = parseHtmlPage(fs.readFileSync(files[0]!, 'utf8').slice(0, 200_000), root).title
  const label = dirs.length > 1 ? `Full account export (${dirs.length} chats)` : `Chat: ${firstTitle ?? path.basename(root)}`

  return {
    format: 'tg_export_html',
    label,
    fingerprint,
    async *items(ctx: ImportContext): AsyncGenerator<ImportItem> {
      const db = ctx.db
      const selfId = ctx.accountUserId
      const selfName = ctx.accountName
      if (!selfId || !selfName) ctx.warn('The account is not signed in, so your own messages cannot be recognized in an HTML export')
      let matchedByMessages = 0
      let matchedBySharedMessages = 0
      // A full export's chat list says which chats are private, groups or channels.
      const listed = listedChatTypes(root)
      const index = new NameIndex(db, ctx.accountId)
      const ownerNames = new Set<string>()
      if (selfId !== null) {
        const add = (...parts: (string | null)[]) => {
          const n = normalizeName(parts.filter(Boolean).join(' '))
          if (n) ownerNames.add(n)
        }
        const u = db.prepare('SELECT first_name, last_name, custom_name FROM users WHERE user_id = ?').get(selfId) as
          | { first_name: string | null; last_name: string | null; custom_name: string | null }
          | undefined
        if (u) (add(u.first_name, u.last_name), add(u.custom_name))
        for (const s of db.prepare("SELECT DISTINCT first_name, last_name FROM user_snapshots WHERE user_id = ? AND user_type <> 'deleted'").iterate(selfId) as IterableIterator<{
          first_name: string | null
          last_name: string | null
        }>)
          add(s.first_name, s.last_name)
      }
      for (const dir of dirs) {
        if (ctx.signal.aborted) return
        const dirPages = pages(dir)
        // Pass 1: chat name and who speaks in it (to tell private chats from groups).
        let title: string | null = null
        const names = new Map<string, Set<string>>()
        const samples: MessageSample[] = []
        let carry: string | null = null
        for (const f of dirPages) {
          const p = parseHtmlPage(fs.readFileSync(f, 'utf8'), dir, carry)
          carry = p.lastFrom
          title = title ?? p.title
          for (const m of p.messages) {
            if (!m.service && m.date !== null) samples.push({ messageId: serverToTdMessageId(m.serverId), date: m.date })
            if (!m.from) continue
            const pics = names.get(m.from) ?? new Set<string>()
            if (m.pic) pics.add(m.pic)
            names.set(m.from, pics)
          }
        }
        const name = title ?? path.basename(dir)
        const who = attributeSenders(name, names, selfName)
        for (const n of names.keys()) if (n !== name && ownerNames.has(normalizeName(n))) who.owners.add(n)
        const type = listed.get(path.basename(dir))
        // In a private chat, everyone but the account is the other person.
        if ((type === 'private' || type === 'bot') && who.owners.size) for (const n of names.keys()) if (!who.owners.has(n)) who.peers.add(n)
        const others = [...names.keys()].filter((n) => !who.owners.has(n))
        if (who.owners.size === 0 && names.has(name) && names.size > 1) ctx.warn(`Could not tell your own messages in «${name}» apart from other people's`)
        yield { t: 'phase', phase: `Chat: ${name}`, total: null }

        // Which chat is this? One already known that has the same messages, else
        // one known by name, else a synthetic one.
        let chatId: number
        let kind: ChatKind
        let peerUserId: number | null = null
        // "Deleted Account" names no one: every deleted person's chat has it. Such
        // a chat is told apart by its first message instead (ids of personal
        // chats are unique within the account), and matched only by its messages.
        const nameless = isNamelessTitle(name)
        // (not Math.min(...ids): spreading a large chat's ids overflows the stack)
        const firstId = samples.reduce<number | null>((lo, s) => (lo === null || s.messageId < lo ? s.messageId : lo), null)
        const key = nameless ? `html|deleted|${firstId ?? path.basename(dir)}` : `html|${name}`
        const none = { found: null, ambiguous: false } as const
        const groupMatch = nameless ? none : index.groupChat(name)
        const privateMatch = nameless ? none : index.privateChat(name)
        const looksPrivate = type ? type === 'private' || type === 'bot' : nameless || others.every((n) => n === name || who.peers.has(n))
        // A personal chat holding most of these messages is this one, whatever
        // either is called; but not the placeholder older versions put every
        // "Deleted Account" chat in (this chat is taken back out of it below).
        const shared = new Set([syntheticChatId('html|Deleted Account'), syntheticUserId('html|Deleted Account')])
        let byMessages = matchChatByMessages(db, ctx.accountId, ctx.sourceId, name, samples)
        if (byMessages?.messagesOnly && (shared.has(byMessages.chatId) || shared.has(byMessages.peerUserId ?? 0))) byMessages = null
        // Groups an import made of this chat before it knew the chat is private
        // (this backup imported earlier, or another backup of the chat).
        const madeGroups = new Set<number>()
        if (type && looksPrivate) {
          for (const g of [syntheticChatId(key), syntheticChatId(`html|${name}`)]) if (!shared.has(g)) madeGroups.add(g)
          if (byMessages?.kind === 'basic_group' && isSyntheticChat(byMessages.chatId) && !shared.has(byMessages.chatId)) {
            madeGroups.add(byMessages.chatId)
            byMessages = null
          }
        }
        // A private chat an import made of this group or channel before it knew.
        const madePrivate =
          type !== undefined && !looksPrivate && byMessages !== null && (byMessages.kind === 'private' || byMessages.kind === 'bot') && isSyntheticUser(byMessages.chatId)
        if (byMessages && madePrivate) {
          chatId = byMessages.chatId
          kind = type === 'channel' ? 'channel' : 'basic_group'
          yield { t: 'to-group', chatId, kind, title: name }
        } else if (byMessages) {
          chatId = byMessages.chatId
          kind = byMessages.kind
          peerUserId = byMessages.kind === 'private' || byMessages.kind === 'bot' ? byMessages.peerUserId : null
          if (byMessages.messagesOnly) matchedBySharedMessages++
          else if (byMessages.byOldName) matchedByMessages++
        } else if (looksPrivate && privateMatch.found) {
          chatId = privateMatch.found.chat_id
          kind = privateMatch.found.kind
          peerUserId = privateMatch.found.peer_user_id
        } else if (!looksPrivate && groupMatch.found) {
          chatId = groupMatch.found.chat_id
          kind = groupMatch.found.kind
        } else {
          if ((looksPrivate ? privateMatch : groupMatch).ambiguous) ctx.warn(`Several known chats are named «${name}». Imported it as a separate chat.`)
          if (looksPrivate) {
            peerUserId = syntheticUserId(key)
            chatId = peerUserId
            kind = type === 'bot' ? 'bot' : 'private'
          } else {
            chatId = syntheticChatId(key)
            kind = type === 'channel' ? 'channel' : 'basic_group'
          }
        }
        if (peerUserId && peerUserId >= 8_000_000_000_000) {
          const patch = nameless
            ? { userId: peerUserId, userType: 'deleted' as const }
            : { userId: peerUserId, userType: type === 'bot' ? ('bot' as const) : ('unknown' as const), ...splitName(name) }
          yield { t: 'user', at: exportedAt, patch }
        }
        yield { t: 'chat', at: exportedAt, rec: { chatId, kind, peerUserId, title: kind === 'private' || kind === 'bot' ? undefined : name } }
        if (peerUserId) for (const g of madeGroups) if (g !== chatId) yield { t: 'to-private', chatId: g, intoChatId: chatId, peerUserId, names: [name, ...who.peers] }
        // An earlier run of this import may have placed the chat elsewhere (as a
        // placeholder group or private chat): bring its messages over, so they
        // are updated below instead of duplicated.
        // Older versions put every "Deleted Account" chat in one placeholder:
        // take back just this chat's messages.
        const only = nameless ? samples.map((s) => s.messageId) : undefined
        for (const old of [syntheticChatId(`html|${name}`), syntheticUserId(`html|${name}`)]) {
          if (old !== chatId) yield { t: 'relocate', fromChatId: old, toChatId: chatId, messageIds: only }
        }

        // Senders by display name.
        const senders = new Map<string, number | null>()
        for (const n of who.owners) senders.set(n, selfId)
        if (peerUserId) for (const n of [name, ...who.peers]) senders.set(n, peerUserId)
        const aliasOf = (u: number | null) =>
          u === null ? null : ((db.prepare('SELECT to_user_id FROM user_aliases WHERE from_user_id = ?').get(u) as { to_user_id: number } | undefined)?.to_user_id ?? u)
        const resolve = function* (n: string): Generator<ImportItem, number | null> {
          const known = senders.get(n)
          if (known !== undefined) return known
          const inChat = isNamelessTitle(n) ? null : index.senderIn(chatId, n).found
          // A placeholder an earlier run made for them (the chat may have been
          // placed elsewhere then), possibly merged into someone since.
          const earlier = [chatId, syntheticChatId(`html|${name}`), syntheticUserId(`html|${name}`)]
            .map((c) => syntheticUserId(`html|${c}|${n}`))
            .find((u) => db.prepare('SELECT 1 FROM user_aliases WHERE from_user_id = ? UNION ALL SELECT 1 FROM users WHERE user_id = ?').get(u, u))
          let id: number
          if (inChat !== null) id = inChat
          else if (earlier !== undefined) id = earlier
          else {
            id = syntheticUserId(`html|${chatId}|${n}`)
            yield { t: 'user', at: exportedAt, patch: { userId: id, userType: 'unknown', ...namePatch(db, id, n) } }
          }
          senders.set(n, id)
          return id
        }

        carry = null
        for (const f of dirPages) {
          if (ctx.signal.aborted) return
          const p = parseHtmlPage(fs.readFileSync(f, 'utf8'), dir, carry)
          carry = p.lastFrom
          for (const m of p.messages) {
            if (m.date === null) {
              ctx.warn('Skipped messages without a date')
              continue
            }
            const senderUserId = m.from ? yield* resolve(m.from) : null
            const outgoing = m.from !== null && (who.owners.has(m.from) || (selfId !== null && aliasOf(senderUserId) === selfId))
            const forward: ForwardDTO | null = m.forwardedFrom !== null ? { type: 'unknown', name: m.forwardedFrom, date: 0 } : null
            const rec: MessageRecord = {
              chatId,
              messageId: serverToTdMessageId(m.serverId),
              date: m.date,
              senderUserId,
              isOutgoing: outgoing,
              kind: m.kind,
              text: m.text,
              replyTo: m.replyTo ? { chatId, messageId: serverToTdMessageId(m.replyTo) } : null,
              forward,
              extra: m.extra,
              media: m.media,
              versionless: m.service || m.kind === 'call',
              // Senders are inferred from names and avatars: let a re-import correct them.
              reattribute: true,
            }
            yield { t: 'message', rec }
          }
        }
      }
      if (matchedByMessages) {
        ctx.warn(`${matchedByMessages} chat(s) matched to known chats by an earlier name and shared messages`)
      }
      if (matchedBySharedMessages) {
        ctx.warn(`${matchedBySharedMessages} personal chat(s) with a different name were matched to a known person because most of their messages were already in the archive`)
      }
    },
  }
}
