import { safeLinkUrl } from '@safetygram/shared'
import type * as Td from 'tdlib-types'
import { describe, expect, it } from 'vitest'
import { Queries } from '../src/api/queries.ts'
import { normalizeContent, normalizeMessage } from '../src/telegram/normalize.ts'
import { testServices } from './helpers.ts'

const plain = (text: string) => ({ _: 'richTextPlain', text })
const file = (id: number, uniq: string) => ({
  _: 'file',
  id,
  size: 1000,
  expected_size: 1000,
  local: { _: 'localFile', path: '', is_downloading_completed: false },
  remote: { _: 'remoteFile', id: `r${id}`, unique_id: uniq },
})

const rich = (isFull: boolean) =>
  ({
    _: 'messageRichMessage',
    message: {
      _: 'richMessage',
      is_rtl: false,
      is_full: isFull,
      blocks: [
        { _: 'pageBlockTitle', title: plain('Trip notes') },
        { _: 'pageBlockParagraph', text: { _: 'richTexts', texts: [plain('Bring '), { _: 'richTextBold', text: plain('boots') }, plain('.')] } },
        {
          _: 'pageBlockList',
          items: [
            { _: 'pageBlockListItem', label: '•', has_checkbox: true, is_checked: true, value: 0, type: '', blocks: [{ _: 'pageBlockParagraph', text: plain('Tent') }] },
          ],
        },
        {
          _: 'pageBlockPhoto',
          url: '',
          has_spoiler: false,
          photo: {
            _: 'photo',
            sizes: [
              { _: 'photoSize', type: 's', width: 90, height: 60, photo: file(1, 'small') },
              { _: 'photoSize', type: 'y', width: 1280, height: 853, photo: file(2, 'big') },
            ],
          },
          caption: { _: 'pageBlockCaption', text: plain('The view') },
        },
        ...(isFull
          ? [
              {
                _: 'pageBlockTable',
                is_bordered: true,
                is_striped: false,
                is_compact: false,
                cells: [[{ _: 'pageBlockTableCell', text: plain('Day 1'), is_header: true, colspan: 1, rowspan: 1, align: { _: 'pageBlockHorizontalAlignmentLeft' }, valign: { _: 'pageBlockVerticalAlignmentTop' } }]],
              },
              { _: 'pageBlockSomethingNew' },
            ]
          : []),
      ],
    },
  }) as unknown as Td.MessageContent

const message = (isFull: boolean) =>
  ({
    _: 'message',
    id: 5 * 2 ** 20,
    chat_id: 777,
    sender_id: { _: 'messageSenderUser', user_id: 777 },
    is_outgoing: false,
    date: 1_700_000_000,
    edit_date: 0,
    media_album_id: '0',
    content: rich(isFull),
  }) as unknown as Td.message

describe('rich message links', () => {
  it('only http, https, tg, mailto and tel URLs count as links', () => {
    for (const ok of ['https://example.com/x', 'http://a.b', 'tg://resolve?domain=x', 'mailto:a@b.c', 'tel:+123', ' HTTPS://Example.com']) expect(safeLinkUrl(ok)).toBe(ok.trim())
    for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,<script>', 'vbscript:x', 'file:///etc/passwd', '/relative', '//evil.example', '', null, undefined])
      expect(safeLinkUrl(bad)).toBeNull()
  })

  it('a link with another scheme is kept as plain text, and its button gets no URL', () => {
    const content = {
      _: 'messageRichMessage',
      message: {
        _: 'richMessage',
        is_rtl: false,
        is_full: true,
        blocks: [
          {
            _: 'pageBlockParagraph',
            text: { _: 'richTexts', texts: [{ _: 'richTextUrl', url: 'javascript:alert(1)', text: plain('click') }, { _: 'richTextUrl', url: 'https://ok.example', text: plain('ok') }] },
          },
          {
            _: 'pageBlockButtonRow',
            buttons: [
              { _: 'inlineKeyboardButton', text: plain('bad'), type: { _: 'inlineKeyboardButtonTypeUrl', url: 'data:text/html,x' } },
              { _: 'inlineKeyboardButton', text: plain('good'), type: { _: 'inlineKeyboardButtonTypeUrl', url: 'https://ok.example' } },
            ],
          },
        ],
      },
    } as unknown as Td.MessageContent
    const r = normalizeMessage({ ...message(true), content } as Td.message)
    const doc = (r.extra as { rich: { blocks: unknown[] } }).rich
    expect(doc.blocks[0]).toEqual({ k: 'p', c: ['click', { k: 'link', url: 'https://ok.example', c: ['ok'] }] })
    expect(doc.blocks[1]).toEqual({ k: 'buttons', buttons: [{ c: ['bad'] }, { c: ['good'], url: 'https://ok.example' }] })
  })
})

describe('rich messages', () => {
  it('keep their blocks, their files, and a plain text for search', () => {
    const r = normalizeMessage(message(true))
    expect(r.kind).toBe('rich')
    expect(r.text).toBe('Trip notes\nBring boots.\nTent\nThe view\nDay 1')
    expect(r.media).toMatchObject([{ role: 'main', kind: 'photo', tgUniqueId: 'big', width: 1280 }])
    const doc = (r.extra as { rich: { blocks: { k: string }[]; partial?: boolean } }).rich
    expect(doc.partial).toBeUndefined()
    expect(doc.blocks.map((b) => b.k)).toEqual(['title', 'p', 'list', 'media', 'table', 'unsupported'])
    expect(doc.blocks[1]).toEqual({ k: 'p', c: ['Bring ', { k: 'b', c: ['boots'] }, '.'] })
    expect(doc.blocks[2]).toEqual({ k: 'list', items: [{ label: '•', checkbox: true, checked: true, blocks: [{ k: 'p', c: ['Tent'] }] }] })
    expect(doc.blocks[3]).toEqual({ k: 'media', kind: 'photo', ref: 'big', caption: ['The view'] })
  })

  it('a shortened one is completed in place, without counting as an edit', () => {
    const svc = testServices()
    const live = svc.merge.liveSource(1)
    svc.merge.observeUser(1, live, { userId: 777, firstName: 'Kim' })
    svc.merge.observeChat(1, live, { chatId: 777, kind: 'private', peerUserId: 777 })
    svc.merge.upsertMessage(1, live, normalizeMessage(message(false)))
    const q = new Queries(svc.db, svc.dir, svc.settings)
    const shown = () => q.messagePage(1, 777, {}).messages[0]!
    expect((shown().extra as { rich: { partial?: boolean } }).rich.partial).toBe(true)
    expect(shown().media.map((m) => m.ref)).toEqual(['big'])

    svc.merge.reinterpret(1, live, normalizeContent(777, 5 * 2 ** 20, rich(true), null))
    const m = shown()
    expect(m.kind).toBe('rich')
    expect(m.text).toContain('Day 1')
    expect(m.editCount).toBe(0)
    expect((m.extra as { rich: { partial?: boolean } }).rich.partial).toBeUndefined()
    expect(m.media).toHaveLength(1)
  })

  it('one saved before they were supported is read again from what was saved', () => {
    const svc = testServices()
    const live = svc.merge.liveSource(1)
    svc.merge.observeChat(1, live, { chatId: 777, kind: 'private', peerUserId: 777 })
    // As stored back then: an unknown type.
    svc.merge.upsertMessage(1, live, { ...normalizeMessage(message(true)), kind: 'other', text: null, media: [], extra: { type: 'messageRichMessage' } })
    svc.merge.reinterpret(1, live, normalizeContent(777, 5 * 2 ** 20, rich(true), null))
    const m = new Queries(svc.db, svc.dir, svc.settings).messagePage(1, 777, {}).messages[0]!
    expect(m.kind).toBe('rich')
    expect(m.text).toMatch(/^Trip notes/)
    expect(m.editCount).toBe(0)
    expect(svc.db.prepare('SELECT text FROM message_versions').all()).toEqual([{ text: m.text }])
  })
})
