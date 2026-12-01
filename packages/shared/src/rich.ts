/**
 * A Telegram rich message (headings, lists, tables, quotes, media...), in a
 * compact form of our own that is stored in the message's `extra.rich` and
 * drawn by the web app. Media in it point at the message's attachments by
 * Telegram's unique file id (`MediaDTO.ref`).
 */
/** URL schemes a link from a message (or a backup) may use. */
const LINK_SCHEMES = new Set(['http:', 'https:', 'tg:', 'mailto:', 'tel:'])

/**
 * The URL if it is safe to put in a link (http, https, tg, mailto or tel),
 * else null. Message links come from whoever sent the message, or from a
 * backup file, so `javascript:`, `data:` and the like are never linked.
 */
export function safeLinkUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const m = /^\s*([a-z][a-z0-9+.-]*:)/i.exec(url)
  return m && LINK_SCHEMES.has(m[1]!.toLowerCase()) ? url.trim() : null
}

export interface RichDoc {
  blocks: RichBlock[]
  rtl?: boolean
  /** Telegram sent only the start; the rest is fetched when the account is online. */
  partial?: boolean
}

/** Inline text: plain, or a styled/linked run of more inline text. */
export type RichInline =
  | string
  | { k: 'b' | 'i' | 'u' | 's' | 'spoiler' | 'sub' | 'sup' | 'mark' | 'code'; c: RichInline[] }
  | { k: 'link'; url: string; c: RichInline[] }
  /** A Telegram user (by id) or @username. */
  | { k: 'user'; user?: number; username?: string; c: RichInline[] }
  | { k: 'math'; expr: string }
  /** Changed text: what it was and what it is now. */
  | { k: 'diff'; old: RichInline[]; c: RichInline[] }
  /** A footnote marker (or the footnote's own text, with `name`). */
  | { k: 'ref'; name: string; c: RichInline[] }

export type RichTextKind = 'title' | 'subtitle' | 'h1' | 'h2' | 'h3' | 'h4' | 'kicker' | 'p' | 'footer' | 'thinking'

export type RichMediaKind = 'photo' | 'video' | 'animation' | 'audio' | 'document' | 'voice'

export type RichBlock =
  | { k: RichTextKind; c: RichInline[] }
  | { k: 'pre'; c: RichInline[]; lang?: string }
  | { k: 'byline'; c: RichInline[]; date?: number }
  | { k: 'hr' }
  | { k: 'math'; expr: string }
  | { k: 'list'; items: { label: string; checkbox?: boolean; checked?: boolean; blocks: RichBlock[] }[] }
  | { k: 'quote'; blocks: RichBlock[]; credit?: RichInline[]; expandable?: boolean; pull?: boolean }
  | { k: 'media'; kind: RichMediaKind; ref: string | null; caption?: RichInline[]; credit?: RichInline[]; name?: string; spoiler?: boolean; loop?: boolean }
  | { k: 'gallery'; blocks: RichBlock[]; caption?: RichInline[] }
  | { k: 'embed'; url: string; caption?: RichInline[] }
  | { k: 'post'; url: string; author: string; date?: number; blocks: RichBlock[] }
  | { k: 'chat'; title: string; username: string }
  | { k: 'table'; rows: { c: RichInline[]; header?: boolean; colspan?: number; rowspan?: number; align?: 'left' | 'center' | 'right' }[][]; caption?: RichInline[]; bordered?: boolean; striped?: boolean }
  | { k: 'details'; header: RichInline[]; blocks: RichBlock[]; open?: boolean }
  | { k: 'related'; header: RichInline[]; articles: { url: string; title: string; description?: string }[] }
  | { k: 'map'; lat: number; lon: number; caption?: RichInline[] }
  | { k: 'buttons'; buttons: { c: RichInline[]; url?: string }[] }
  | { k: 'unsupported'; type?: string }
