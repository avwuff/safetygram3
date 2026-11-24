import type { AlertSettings } from '@safetygram/shared'
import type { Logger } from '../log.ts'
import { errMessage } from '../util.ts'

export interface AlertMessage {
  title: string
  body: string
  link: string | null
}

type FetchFn = typeof fetch

/** Delivers alerts to the external channels configured in settings. */
export class AlertSender {
  private readonly log: Logger
  private readonly fetchFn: FetchFn

  constructor(log: Logger, fetchFn: FetchFn = fetch) {
    this.log = log
    this.fetchFn = fetchFn
  }

  async send(cfg: AlertSettings, accountId: number, msg: AlertMessage): Promise<{ channel: string; ok: boolean; error?: string }[]> {
    const jobs: Promise<{ channel: string; ok: boolean; error?: string }>[] = []
    const text = [msg.title, msg.body, msg.link].filter(Boolean).join('\n')
    if (cfg.telegramBot.enabled && cfg.telegramBot.token) {
      const chatId = cfg.telegramBot.perAccountChatId[String(accountId)] || cfg.telegramBot.chatId
      if (chatId) jobs.push(this.wrap('telegram', () => this.telegram(cfg.telegramBot.token, chatId, text)))
    }
    if (cfg.webhook.enabled && cfg.webhook.url) {
      jobs.push(this.wrap('webhook', () => this.post(cfg.webhook.url, { 'content-type': 'application/json' }, JSON.stringify({ ...msg, accountId }))))
    }
    if (cfg.ntfy.enabled && cfg.ntfy.url) {
      const headers: Record<string, string> = { Title: encodeHeader(msg.title), Tags: 'warning' }
      if (cfg.ntfy.token) headers.Authorization = `Bearer ${cfg.ntfy.token}`
      if (msg.link) headers.Click = msg.link
      jobs.push(this.wrap('ntfy', () => this.post(cfg.ntfy.url, headers, [msg.body, msg.link].filter(Boolean).join('\n'))))
    }
    return Promise.all(jobs)
  }

  private async wrap(channel: string, fn: () => Promise<void>) {
    try {
      await fn()
      return { channel, ok: true }
    } catch (e) {
      const error = errMessage(e)
      this.log.warn({ channel, err: error }, 'alert delivery failed')
      return { channel, ok: false, error }
    }
  }

  private async telegram(token: string, chatId: string, text: string): Promise<void> {
    const res = await this.fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`Telegram Bot API ${res.status}: ${await res.text()}`)
  }

  private async post(url: string, headers: Record<string, string>, body: string): Promise<void> {
    const res = await this.fetchFn(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
  }

  /** Find chats that have messaged the bot, so the wizard can pick the destination. */
  async discoverBotChats(token: string): Promise<{ chatId: string; name: string }[]> {
    const res = await this.fetchFn(`https://api.telegram.org/bot${token}/getUpdates`, { signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`Telegram Bot API ${res.status}`)
    const data = (await res.json()) as {
      result?: { message?: { chat: { id: number; first_name?: string; last_name?: string; title?: string; username?: string } } }[]
    }
    const seen = new Map<string, string>()
    for (const u of data.result ?? []) {
      const c = u.message?.chat
      if (!c) continue
      const name = c.title ?? ([c.first_name, c.last_name].filter(Boolean).join(' ') || (c.username ? `@${c.username}` : String(c.id)))
      seen.set(String(c.id), name)
    }
    return [...seen].map(([chatId, name]) => ({ chatId, name }))
  }
}

/** HTTP headers must be latin1; ntfy accepts RFC 2047 encoded-words. */
function encodeHeader(v: string): string {
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v).toString('base64')}?=`
}
