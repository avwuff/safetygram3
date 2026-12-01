import { type RichBlock, type RichDoc, type RichInline, type RichMediaKind, safeLinkUrl } from '@safetygram/shared'
import type * as Td from 'tdlib-types'
import type { MediaRef } from '../ingest/types.ts'
import { fileRef } from './normalize.ts'

type MediaBlock = Extract<RichBlock, { k: 'media' }>
type TextBlockKind = Extract<RichBlock, { c: RichInline[] }>['k']

/**
 * A Telegram rich message as a RichDoc, the files in it, and its plain text
 * (for search, and wherever there is no room for the blocks).
 */
export function richMessage(m: Td.richMessage): { doc: RichDoc; media: MediaRef[]; text: string | null } {
  const media: MediaRef[] = []
  const lines: string[] = []

  const file = (f: Td.file | undefined | null, kind: string, meta: Partial<MediaRef>): string | null => {
    const r = fileRef(f, kind, 'main', meta)
    if (!r) return null
    if (!media.some((x) => x.tgUniqueId && x.tgUniqueId === r.tgUniqueId)) media.push(r)
    return r.tgUniqueId ?? null
  }

  const inl = (t: Td.RichText | undefined | null): RichInline[] => {
    if (!t) return []
    switch (t._) {
      case 'richTextPlain':
        return t.text ? [t.text] : []
      case 'richTexts':
        return t.texts.flatMap(inl)
      case 'richTextBold':
        return [{ k: 'b', c: inl(t.text) }]
      case 'richTextItalic':
        return [{ k: 'i', c: inl(t.text) }]
      case 'richTextUnderline':
        return [{ k: 'u', c: inl(t.text) }]
      case 'richTextStrikethrough':
        return [{ k: 's', c: inl(t.text) }]
      case 'richTextSpoiler':
        return [{ k: 'spoiler', c: inl(t.text) }]
      case 'richTextSubscript':
        return [{ k: 'sub', c: inl(t.text) }]
      case 'richTextSuperscript':
        return [{ k: 'sup', c: inl(t.text) }]
      case 'richTextMarked':
        return [{ k: 'mark', c: inl(t.text) }]
      case 'richTextFixed':
        return [{ k: 'code', c: inl(t.text) }]
      case 'richTextUrl':
      case 'richTextReferenceLink':
      case 'richTextAnchorLink': {
        const url = safeLinkUrl(t.url)
        return url ? [{ k: 'link', url, c: inl(t.text) }] : inl(t.text)
      }
      case 'richTextEmailAddress':
        return [{ k: 'link', url: `mailto:${t.email_address}`, c: inl(t.text) }]
      case 'richTextPhoneNumber':
        return [{ k: 'link', url: `tel:${t.phone_number}`, c: inl(t.text) }]
      case 'richTextMention':
        return [{ k: 'user', username: t.username, c: inl(t.text) }]
      case 'richTextMentionName':
        return [{ k: 'user', user: t.user_id, c: inl(t.text) }]
      case 'richTextDateTime':
      case 'richTextHashtag':
      case 'richTextCashtag':
      case 'richTextBankCardNumber':
      case 'richTextTonAddress':
      case 'richTextBotCommand':
        return inl(t.text)
      case 'richTextCustomEmoji':
        return t.alternative_text ? [t.alternative_text] : []
      case 'richTextMathematicalExpression':
        return [{ k: 'math', expr: t.expression }]
      case 'richTextButton':
        return inl(t.button.text)
      case 'richTextDiff':
        return [{ k: 'diff', old: inl(t.old_text), c: inl(t.text) }]
      case 'richTextReference':
        return [{ k: 'ref', name: t.name, c: inl(t.text) }]
      default:
        // Icons, anchors, and anything newer.
        return []
    }
  }

  /** Plain text of inline text (the new side of a diff). */
  const plain = (c: RichInline[]): string => c.map((x) => (typeof x === 'string' ? x : x.k === 'math' ? x.expr : plain(x.c))).join('')
  const say = (c: RichInline[] | undefined) => {
    const s = c ? plain(c).trim() : ''
    if (s) lines.push(s)
  }
  const caption = (cap: Td.pageBlockCaption | undefined): { caption?: RichInline[]; credit?: RichInline[] } => {
    const c = cap ? inl(cap.text) : []
    const credit = cap?.credit ? inl(cap.credit) : []
    say(c)
    return { ...(c.length ? { caption: c } : {}), ...(credit.length ? { credit } : {}) }
  }
  const photo = (p: Td.photo | undefined | null): string | null => {
    if (!p) return null
    let best: Td.photoSize | undefined
    for (const s of p.sizes) if (!best || s.width * s.height > best.width * best.height) best = s
    return best ? file(best.photo, 'photo', { width: best.width, height: best.height, mime: 'image/jpeg' }) : null
  }
  const mediaBlock = (kind: RichMediaKind, ref: string | null, cap: Td.pageBlockCaption | undefined, more: Partial<MediaBlock> = {}): RichBlock => ({
    k: 'media',
    kind,
    ref,
    ...caption(cap),
    ...more,
  })
  const text = (k: TextBlockKind, t: Td.RichText): RichBlock => {
    const c = inl(t)
    say(c)
    return { k, c } as RichBlock
  }

  const blocks = (bs: Td.PageBlock[] | undefined): RichBlock[] => (bs ?? []).flatMap((b) => block(b))
  const block = (b: Td.PageBlock): RichBlock[] => {
    switch (b._) {
      case 'pageBlockTitle':
        return [text('title', b.title)]
      case 'pageBlockSubtitle':
        return [text('subtitle', b.subtitle)]
      case 'pageBlockHeader':
        return [text('h1', b.header)]
      case 'pageBlockSubheader':
        return [text('h2', b.subheader)]
      case 'pageBlockSectionHeading':
        return [text(b.size <= 1 ? 'h1' : b.size === 2 ? 'h2' : b.size === 3 ? 'h3' : 'h4', b.text)]
      case 'pageBlockKicker':
        return [text('kicker', b.kicker)]
      case 'pageBlockParagraph':
        return [text('p', b.text)]
      case 'pageBlockFooter':
        return [text('footer', b.footer)]
      case 'pageBlockThinking':
        return [text('thinking', b.text)]
      case 'pageBlockPreformatted': {
        const c = inl(b.text)
        say(c)
        return [{ k: 'pre', c, ...(b.language ? { lang: b.language } : {}) }]
      }
      case 'pageBlockAuthorDate': {
        const c = inl(b.author)
        say(c)
        return [{ k: 'byline', c, ...(b.publish_date ? { date: b.publish_date } : {}) }]
      }
      case 'pageBlockDivider':
        return [{ k: 'hr' }]
      case 'pageBlockMathematicalExpression':
        lines.push(b.expression)
        return [{ k: 'math', expr: b.expression }]
      case 'pageBlockAnchor':
        return []
      case 'pageBlockList':
        return [
          {
            k: 'list',
            items: b.items.map((it) => ({
              label: it.label,
              ...(it.has_checkbox ? { checkbox: true, checked: it.is_checked } : {}),
              blocks: blocks(it.blocks),
            })),
          },
        ]
      case 'pageBlockBlockQuote':
      case 'pageBlockExpandableBlockQuote': {
        const inner = blocks(b.blocks)
        const credit = b.credit ? inl(b.credit) : []
        say(credit)
        return [{ k: 'quote', blocks: inner, ...(credit.length ? { credit } : {}), ...(b._ === 'pageBlockExpandableBlockQuote' ? { expandable: true } : {}) }]
      }
      case 'pageBlockPullQuote': {
        const c = inl(b.text)
        say(c)
        const credit = b.credit ? inl(b.credit) : []
        return [{ k: 'quote', pull: true, blocks: [{ k: 'p', c }], ...(credit.length ? { credit } : {}) }]
      }
      case 'pageBlockPhoto':
        return [mediaBlock('photo', photo(b.photo), b.caption, b.has_spoiler ? { spoiler: true } : {})]
      case 'pageBlockAnimation': {
        const a = b.animation
        const ref = a ? file(a.animation, 'animation', { width: a.width, height: a.height, duration: a.duration, mime: a.mime_type, fileName: a.file_name }) : null
        return [mediaBlock('animation', ref, b.caption, b.has_spoiler ? { spoiler: true } : {})]
      }
      case 'pageBlockVideo': {
        const v = b.video
        const ref = v ? file(v.video, 'video', { width: v.width, height: v.height, duration: v.duration, mime: v.mime_type, fileName: v.file_name }) : null
        return [mediaBlock('video', ref, b.caption, { ...(b.is_looped ? { loop: true } : {}), ...(b.has_spoiler ? { spoiler: true } : {}) })]
      }
      case 'pageBlockAudio': {
        const a = b.audio
        const ref = file(a.audio, 'audio', { duration: a.duration, mime: a.mime_type, fileName: a.file_name })
        const name = [a.performer, a.title].filter(Boolean).join(' — ') || a.file_name
        return [mediaBlock('audio', ref, b.caption, name ? { name } : {})]
      }
      case 'pageBlockVoiceNote': {
        const v = b.voice_note
        return [mediaBlock('voice', file(v.voice, 'voice', { duration: v.duration, mime: v.mime_type || 'audio/ogg' }), b.caption)]
      }
      case 'pageBlockDocument': {
        const d = b.document
        return [mediaBlock('document', file(d.document, 'document', { mime: d.mime_type, fileName: d.file_name }), b.caption, d.file_name ? { name: d.file_name } : {})]
      }
      case 'pageBlockCover':
        return block(b.cover)
      case 'pageBlockCollage':
      case 'pageBlockSlideshow': {
        const inner = blocks(b.blocks)
        return [{ k: 'gallery', blocks: inner, ...caption(b.caption) }]
      }
      case 'pageBlockEmbedded':
        lines.push(b.url)
        return [{ k: 'embed', url: b.url, ...caption(b.caption) }]
      case 'pageBlockEmbeddedPost':
        say([b.author])
        return [{ k: 'post', url: b.url, author: b.author, ...(b.date ? { date: b.date } : {}), blocks: blocks(b.blocks) }]
      case 'pageBlockChatLink':
        say([b.title])
        return [{ k: 'chat', title: b.title, username: b.username }]
      case 'pageBlockTable': {
        const cap = b.caption ? inl(b.caption) : []
        say(cap)
        const align = (a: Td.PageBlockHorizontalAlignment | undefined) =>
          a?._ === 'pageBlockHorizontalAlignmentCenter' ? ('center' as const) : a?._ === 'pageBlockHorizontalAlignmentRight' ? ('right' as const) : undefined
        const rows = b.cells.map((row) =>
          row.map((cell) => {
            const c = inl(cell.text)
            const a = align(cell.align)
            return {
              c,
              ...(cell.is_header ? { header: true } : {}),
              ...(cell.colspan > 1 ? { colspan: cell.colspan } : {}),
              ...(cell.rowspan > 1 ? { rowspan: cell.rowspan } : {}),
              ...(a ? { align: a } : {}),
            }
          }),
        )
        for (const row of rows) say(row.flatMap((x, i) => (i ? [' | ', ...x.c] : x.c)))
        return [{ k: 'table', rows, ...(cap.length ? { caption: cap } : {}), ...(b.is_bordered ? { bordered: true } : {}), ...(b.is_striped ? { striped: true } : {}) }]
      }
      case 'pageBlockDetails': {
        const header = inl(b.header)
        say(header)
        return [{ k: 'details', header, blocks: blocks(b.blocks), ...(b.is_open ? { open: true } : {}) }]
      }
      case 'pageBlockRelatedArticles': {
        const header = inl(b.header)
        say(header)
        for (const a of b.articles) say([a.title])
        return [{ k: 'related', header, articles: b.articles.map((a) => ({ url: a.url, title: a.title, ...(a.description ? { description: a.description } : {}) })) }]
      }
      case 'pageBlockMap':
        return [{ k: 'map', lat: b.location.latitude, lon: b.location.longitude, ...caption(b.caption) }]
      case 'pageBlockButtonRow':
        return [
          {
            k: 'buttons',
            buttons: b.buttons.map((x) => {
              const c = inl(x.text)
              say(c)
              const url = x.type._ === 'inlineKeyboardButtonTypeUrl' ? safeLinkUrl(x.type.url) : null
              return { c, ...(url ? { url } : {}) }
            }),
          },
        ]
      default:
        return [{ k: 'unsupported', type: (b as { _: string })._ }]
    }
  }

  const doc: RichDoc = { blocks: blocks(m.blocks), ...(m.is_rtl ? { rtl: true } : {}), ...(m.is_full ? {} : { partial: true }) }
  return { doc, media, text: lines.length ? lines.join('\n') : null }
}
