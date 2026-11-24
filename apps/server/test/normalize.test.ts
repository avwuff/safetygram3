import type * as Td from 'tdlib-types'
import { describe, expect, it } from 'vitest'
import { normalizeChat, normalizeMessage, normalizeUser } from '../src/telegram/normalize.ts'

const file = (id: number, uniq: string, size = 1000, done = false): Td.file =>
  ({
    _: 'file',
    id,
    size,
    expected_size: size,
    local: { _: 'localFile', path: done ? `/td/${id}` : '', is_downloading_completed: done },
    remote: { _: 'remoteFile', id: `r${id}`, unique_id: uniq },
  }) as unknown as Td.file

const base = {
  _: 'message',
  id: 3 * 2 ** 20,
  chat_id: 777,
  sender_id: { _: 'messageSenderUser', user_id: 777 },
  is_outgoing: false,
  date: 1_700_000_000,
  edit_date: 0,
  media_album_id: '0',
}

describe('normalizeMessage', () => {
  it('text message', () => {
    const m = { ...base, content: { _: 'messageText', text: { _: 'formattedText', text: 'hi', entities: [] } } } as unknown as Td.message
    const r = normalizeMessage(m)
    expect(r).toMatchObject({ chatId: 777, messageId: 3 * 2 ** 20, senderUserId: 777, kind: 'text', text: 'hi', media: [], albumId: null })
  })

  it('photo picks the largest size and keeps the caption', () => {
    const m = {
      ...base,
      media_album_id: '123',
      content: {
        _: 'messagePhoto',
        caption: { _: 'formattedText', text: 'look', entities: [] },
        photo: {
          _: 'photo',
          sizes: [
            { _: 'photoSize', type: 's', width: 90, height: 60, photo: file(1, 'small') },
            { _: 'photoSize', type: 'y', width: 1280, height: 853, photo: file(2, 'big', 200_000) },
          ],
        },
      },
    } as unknown as Td.message
    const r = normalizeMessage(m)
    expect(r.kind).toBe('photo')
    expect(r.text).toBe('look')
    expect(r.albumId).toBe('123')
    expect(r.media).toEqual([expect.objectContaining({ role: 'main', tgUniqueId: 'big', tgFileId: 2, width: 1280, size: 200_000 })])
  })

  it('video note includes thumbnail', () => {
    const m = {
      ...base,
      content: {
        _: 'messageVideoNote',
        video_note: { _: 'videoNote', duration: 5, length: 240, thumbnail: { _: 'thumbnail', width: 240, height: 240, file: file(5, 'th') }, video: file(6, 'vid') },
      },
    } as unknown as Td.message
    expect(normalizeMessage(m).media.map((x) => x.role)).toEqual(['main', 'thumbnail'])
  })

  it('forwards and replies', () => {
    const m = {
      ...base,
      content: { _: 'messageText', text: { _: 'formattedText', text: 'fwd', entities: [] } },
      forward_info: { _: 'messageForwardInfo', date: 1_600_000_000, origin: { _: 'messageOriginHiddenUser', sender_name: 'Someone' } },
      reply_to: { _: 'messageReplyToMessage', chat_id: 777, message_id: 2 * 2 ** 20 },
    } as unknown as Td.message
    const r = normalizeMessage(m)
    expect(r.forward).toEqual({ type: 'hidden_user', name: 'Someone', date: 1_600_000_000 })
    expect(r.replyTo).toEqual({ chatId: 777, messageId: 2 * 2 ** 20 })
  })

  it('service messages get readable text; unknown types are kept as "other"', () => {
    const s = normalizeMessage({ ...base, content: { _: 'messageChatChangeTitle', title: 'New' } } as unknown as Td.message)
    expect(s).toMatchObject({ kind: 'service', text: 'changed the title to "New"' })
    const o = normalizeMessage({ ...base, content: { _: 'messageGiftFromTheFuture' } } as unknown as Td.message)
    expect(o).toMatchObject({ kind: 'other', extra: { type: 'messageGiftFromTheFuture' } })
  })

  it('self-destructing media is flagged', () => {
    const m = {
      ...base,
      self_destruct_type: { _: 'messageSelfDestructTypeImmediately' },
      content: { _: 'messagePhoto', caption: { _: 'formattedText', text: '' }, photo: { _: 'photo', sizes: [{ _: 'photoSize', width: 1, height: 1, photo: file(9, 'x') }] } },
    } as unknown as Td.message
    expect(normalizeMessage(m).selfDestructing).toBe(true)
  })
})

describe('normalizeUser / normalizeChat', () => {
  it('deleted users carry no identity fields', () => {
    const u = { _: 'user', id: 5, first_name: '', last_name: '', phone_number: '', type: { _: 'userTypeDeleted' }, is_contact: false } as unknown as Td.user
    expect(normalizeUser(u)).toEqual({ userId: 5, userType: 'deleted' })
  })

  it('regular users: empty phone means "hidden", not removed', () => {
    const u = {
      _: 'user',
      id: 5,
      first_name: 'A',
      last_name: 'B',
      phone_number: '',
      usernames: { _: 'usernames', active_usernames: ['ab'], editable_username: 'ab' },
      type: { _: 'userTypeRegular' },
      is_contact: true,
    } as unknown as Td.user
    expect(normalizeUser(u)).toMatchObject({ userId: 5, userType: 'regular', firstName: 'A', username: 'ab', phone: undefined, isContact: true })
  })

  it('chat kinds', () => {
    const mk = (type: unknown) => ({ _: 'chat', id: 1, title: 'T', type }) as unknown as Td.chat
    expect(normalizeChat(mk({ _: 'chatTypePrivate', user_id: 9 }), () => false)).toMatchObject({ kind: 'private', peerUserId: 9 })
    expect(normalizeChat(mk({ _: 'chatTypePrivate', user_id: 9 }), () => true)).toMatchObject({ kind: 'bot' })
    expect(normalizeChat(mk({ _: 'chatTypeSupergroup', supergroup_id: 1, is_channel: true }), () => false).kind).toBe('channel')
    expect(normalizeChat(mk({ _: 'chatTypeSupergroup', supergroup_id: 1, is_channel: false }), () => false).kind).toBe('supergroup')
    expect(normalizeChat(mk({ _: 'chatTypeSecret', secret_chat_id: 3, user_id: 9 }), () => false)).toMatchObject({ kind: 'secret', peerUserId: 9 })
  })
})
