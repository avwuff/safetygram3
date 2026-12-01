import { type ChatDTO, type GlobalSettings, POLICY_KINDS, type PolicyKind } from '@safetygram/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Send } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Link } from 'react-router'
import { ChatPolicyModal, MediaPolicyEditor } from '../components/ChatPolicy'
import { Badge, Button, Card, ErrorBox, Field, Input, Loading, PageHeader, Select, Switch, Tabs } from '../components/ui'
import { api } from '../lib/api'
import { fmtAgo, fmtFull, KIND_LABEL } from '../lib/format'
import { type Theme, useTheme } from '../lib/theme'

type Section = 'logging' | 'alerts' | 'retention' | 'security' | 'appearance'

const POLICY_LABEL: Record<PolicyKind, { title: string; hint: string }> = {
  private: { title: 'Private chats', hint: 'One-on-one conversations.' },
  secret: { title: 'Secret chats', hint: 'End-to-end encrypted chats started on this device.' },
  bot: { title: 'Bots', hint: 'Chats with bots.' },
  group: { title: 'Groups', hint: 'Basic groups and supergroups.' },
  channel: { title: 'Channels', hint: 'Broadcast channels you follow.' },
}

export function SettingsPage() {
  const qc = useQueryClient()
  const [section, setSection] = useState<Section>('logging')
  const remote = useQuery({ queryKey: ['settings'], queryFn: () => api.get<GlobalSettings>('/api/settings') })
  const [draft, setDraft] = useState<GlobalSettings | null>(null)
  useEffect(() => {
    if (remote.data && !draft) setDraft(remote.data)
  }, [remote.data, draft])
  const save = useMutation({
    mutationFn: (s: GlobalSettings) => api.put<GlobalSettings>('/api/settings', s),
    onSuccess: (s) => {
      qc.setQueryData(['settings'], s)
      setDraft(s)
    },
  })
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(remote.data)

  if (!draft) return <Loading />
  const set = (fn: (s: GlobalSettings) => GlobalSettings) => setDraft((d) => (d ? fn(structuredClone(d)) : d))

  return (
    <>
      <PageHeader
        title="Settings"
        actions={
          section !== 'security' && section !== 'appearance' && (
            <>
              {dirty && (
                <Button variant="ghost" onClick={() => setDraft(remote.data ?? null)}>
                  Discard
                </Button>
              )}
              <Button variant="primary" disabled={!dirty} busy={save.isPending} onClick={() => save.mutate(draft)}>
                {save.isSuccess && !dirty ? 'Saved' : 'Save changes'}
              </Button>
            </>
          )
        }
      />
      <div className="mb-5">
        <Tabs
          value={section}
          onChange={setSection}
          options={[
            { value: 'logging', label: 'Logging & media' },
            { value: 'alerts', label: 'Alerts' },
            { value: 'retention', label: 'Retention' },
            { value: 'security', label: 'Security' },
            { value: 'appearance', label: 'Appearance' },
          ]}
        />
      </div>
      <ErrorBox error={save.error} />
      <div className="space-y-5">
        {section === 'logging' && <LoggingSection s={draft} set={set} />}
        {section === 'alerts' && <AlertsSection s={draft} set={set} dirty={dirty} />}
        {section === 'retention' && <RetentionSection s={draft} set={set} />}
        {section === 'security' && <SecuritySection />}
        {section === 'appearance' && <AppearanceSection />}
      </div>
    </>
  )
}

type SectionProps = { s: GlobalSettings; set: (fn: (s: GlobalSettings) => GlobalSettings) => void }

function LoggingSection({ s, set }: SectionProps) {
  return (
    <>
      {POLICY_KINDS.map((k) => {
        const p = s.policies[k]
        return (
          <Card key={k} title={POLICY_LABEL[k].title}>
            <div className="grid gap-6 md:grid-cols-[14rem_1fr]">
              <div className="space-y-2">
                <p className="text-sm text-zinc-500">{POLICY_LABEL[k].hint}</p>
                <Switch
                  checked={p.logMessages}
                  onChange={(v) =>
                    set((d) => {
                      d.policies[k].logMessages = v
                      return d
                    })
                  }
                  label="Log messages"
                />
              </div>
              <MediaPolicyEditor
                value={p.media}
                onChange={(m) =>
                  set((d) => {
                    d.policies[k].media = m
                    return d
                  })
                }
              />
            </div>
          </Card>
        )
      })}
      <ChatOverrides />
    </>
  )
}

function ChatOverrides() {
  const list = useQuery({ queryKey: ['chatPolicies'], queryFn: () => api.get<ChatDTO[]>('/api/chat-policies') })
  const [editing, setEditing] = useState<ChatDTO | null>(null)
  return (
    <Card title="Per-chat overrides">
      <p className="mb-3 text-sm text-zinc-500">
        Turn logging or media on or off for individual chats from the chat itself (the sliders button at the top of a chat). For example, log just a few groups, or keep all
        media from one channel.
      </p>
      {list.isPending ? (
        <Loading />
      ) : !list.data?.length ? (
        <p className="text-sm text-zinc-500">
          No overrides yet. <Link to="/chats" className="text-brand-600 hover:underline">Browse chats</Link> (untick “only chats with logged messages” to see everything).
        </p>
      ) : (
        <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {list.data.map((c) => (
            <li key={`${c.accountId}:${c.chatId}`} className="flex items-center gap-2 py-2 text-sm">
              <Badge>{KIND_LABEL[c.kind]}</Badge>
              <Link to={`/chats/${c.accountId}/${c.chatId}`} className="truncate hover:underline">
                {c.title}
              </Link>
              <span className="ml-auto flex shrink-0 gap-1.5">
                {c.policy?.mode === 'ignore' && <Badge tone="zinc">ignored</Badge>}
                {c.policy?.mode === 'custom' && (
                  <>
                    <Badge tone={c.resolved.logMessages ? 'green' : 'zinc'}>{c.resolved.logMessages ? 'logging' : 'not logging'}</Badge>
                    <Badge tone={c.resolved.media.download ? 'blue' : 'zinc'}>{c.resolved.media.download ? 'media' : 'no media'}</Badge>
                  </>
                )}
                {c.policy?.watch && <Badge tone="violet">watching members</Badge>}
                <Button size="sm" variant="ghost" onClick={() => setEditing(c)}>
                  Edit
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {editing && <ChatPolicyModal open onClose={() => setEditing(null)} chat={editing} />}
    </Card>
  )
}

function TestResult({ results }: { results: { channel: string; ok: boolean; error?: string }[] }) {
  if (results.length === 0) return <p className="text-sm text-amber-600">No alert channels are enabled.</p>
  return (
    <ul className="space-y-1 text-sm">
      {results.map((r) => (
        <li key={r.channel} className={r.ok ? 'text-emerald-600' : 'text-red-600'}>
          {r.channel}: {r.ok ? 'sent' : r.error}
        </li>
      ))}
    </ul>
  )
}

function AlertsSection({ s, set, dirty }: SectionProps & { dirty: boolean }) {
  const a = s.alerts
  const upd = (fn: (a: GlobalSettings['alerts']) => void) =>
    set((d) => {
      fn(d.alerts)
      return d
    })
  const test = useMutation({ mutationFn: () => api.post<{ channel: string; ok: boolean; error?: string }[]>('/api/alerts/test') })
  const discover = useMutation({ mutationFn: () => api.post<{ chatId: string; name: string }[]>('/api/alerts/telegram/discover', { token: a.telegramBot.token }) })

  return (
    <>
      <Card title="What to alert on">
        <div className="space-y-4">
          <p className="text-sm text-zinc-500">Deleted chats are always alerted immediately. Everything is also recorded on the Alerts page.</p>
          <Field label="Individual deleted messages">
            <Select value={a.messageDeletions} onChange={(e) => upd((x) => void (x.messageDeletions = e.target.value as typeof x.messageDeletions))} className="max-w-xs">
              <option value="instant">Alert immediately</option>
              <option value="hourly">Hourly summary</option>
              <option value="off">Don't alert (still recorded)</option>
            </Select>
          </Field>
          <Switch
            checked={a.groupMessageDeletions}
            onChange={(v) => upd((x) => void (x.groupMessageDeletions = v))}
            label="Deleted messages in groups and channels"
            hint="Show them on the Alerts page and the dashboard, and alert on them as above. Off by default: people delete their own messages in groups all the time. They are still marked deleted in the chat either way."
          />
          <div className="space-y-3">
            <div className="text-sm font-medium">Deleted accounts</div>
            <Switch checked={a.accountDeletion.privatePartners} onChange={(v) => upd((x) => void (x.accountDeletion.privatePartners = v))} label="People you've chatted with privately" />
            <Switch checked={a.accountDeletion.contacts} onChange={(v) => upd((x) => void (x.accountDeletion.contacts = v))} label="Your contacts" />
            <Switch
              checked={a.accountDeletion.groupMembers}
              onChange={(v) => upd((x) => void (x.accountDeletion.groupMembers = v))}
              label="Anyone in your groups"
              hint="Can be noisy in large groups. You can instead watch specific groups from their chat settings."
            />
          </div>
          <Switch checked={a.logins} onChange={(v) => upd((x) => void (x.logins = v))} label="Sign-ins to this web interface" />
        </div>
      </Card>

      <Card title="Telegram bot">
        <div className="space-y-4">
          <Switch checked={a.telegramBot.enabled} onChange={(v) => upd((x) => void (x.telegramBot.enabled = v))} label="Send alerts through a Telegram bot" />
          <ol className="list-decimal space-y-1 pl-5 text-sm text-zinc-500">
            <li>
              Create a bot with <span className="font-mono">@BotFather</span> and paste its token below.
            </li>
            <li>Send your bot any message from the account that should receive alerts.</li>
            <li>Click “Find my chat” and pick it.</li>
          </ol>
          <Field label="Bot token">
            <Input type="password" value={a.telegramBot.token} onChange={(e) => upd((x) => void (x.telegramBot.token = e.target.value.trim()))} placeholder="123456:ABC…" />
          </Field>
          <div className="flex items-end gap-2">
            <Field label="Chat ID">
              <Input value={a.telegramBot.chatId} onChange={(e) => upd((x) => void (x.telegramBot.chatId = e.target.value.trim()))} />
            </Field>
            <Button busy={discover.isPending} disabled={a.telegramBot.token.length < 10} onClick={() => discover.mutate()}>
              Find my chat
            </Button>
          </div>
          <ErrorBox error={discover.error} />
          {discover.data &&
            (discover.data.length === 0 ? (
              <p className="text-sm text-amber-600">No messages found. Send the bot a message, then try again.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {discover.data.map((c) => (
                  <Button key={c.chatId} size="sm" onClick={() => upd((x) => void (x.telegramBot.chatId = c.chatId))}>
                    {c.name} ({c.chatId})
                  </Button>
                ))}
              </div>
            ))}
        </div>
      </Card>

      <Card title="ntfy">
        <div className="space-y-4">
          <Switch checked={a.ntfy.enabled} onChange={(v) => upd((x) => void (x.ntfy.enabled = v))} label="Push alerts to an ntfy topic" />
          <Field label="Topic URL" hint="e.g. https://ntfy.sh/your-secret-topic">
            <Input value={a.ntfy.url} onChange={(e) => upd((x) => void (x.ntfy.url = e.target.value.trim()))} />
          </Field>
          <Field label="Access token (optional)">
            <Input type="password" value={a.ntfy.token} onChange={(e) => upd((x) => void (x.ntfy.token = e.target.value.trim()))} />
          </Field>
        </div>
      </Card>

      <Card title="Webhook">
        <div className="space-y-4">
          <Switch checked={a.webhook.enabled} onChange={(v) => upd((x) => void (x.webhook.enabled = v))} label="POST alerts as JSON to a URL" />
          <Field label="URL">
            <Input value={a.webhook.url} onChange={(e) => upd((x) => void (x.webhook.url = e.target.value.trim()))} />
          </Field>
        </div>
      </Card>

      <Card title="Links">
        <Field label="Public URL of this Safetygram" hint="Optional. Used to put clickable links in alerts, e.g. http://nas.local:40490">
          <Input value={a.publicUrl} onChange={(e) => upd((x) => void (x.publicUrl = e.target.value.trim()))} />
        </Field>
      </Card>

      <div className="flex items-center gap-3">
        <Button busy={test.isPending} disabled={dirty} onClick={() => test.mutate()} title={dirty ? 'Save changes first' : undefined}>
          <Send className="size-4" /> Send test alert
        </Button>
        {dirty && <span className="text-sm text-zinc-500">Save first to test the new settings.</span>}
        <ErrorBox error={test.error} />
        {test.data && <TestResult results={test.data} />}
      </div>
    </>
  )
}

function RetentionSection({ s, set }: SectionProps) {
  const r = s.retention
  const upd = (k: keyof GlobalSettings['retention']) => (v: boolean) =>
    set((d) => {
      d.retention[k] = v
      return d
    })
  const row = (k: keyof GlobalSettings['retention'], label: ReactNode, hint: ReactNode) => <Switch checked={r[k]} onChange={upd(k)} label={label} hint={hint} />
  return (
    <>
      <Card title="Keep media that matters">
        <div className="space-y-4">
          <p className="text-sm text-zinc-500">These win over the time limits set under Logging & media.</p>
          {row('pinDeletedMessageMedia', 'Keep media from deleted messages forever', 'When a message is deleted, its photos and files are never cleaned up.')}
          {row('pinWipedChatMedia', 'Keep media from deleted chats forever', 'Applies to the whole chat when it is wiped.')}
          {row('pinDeletedAccountMedia', 'Keep media from deleted accounts forever', 'Everything shared by someone who later deleted their account.')}
          {row('alwaysKeepProfilePhotos', 'Always save profile photos', 'Of chat partners and contacts, even if media saving is off.')}
          {row('alwaysCaptureSelfDestructing', 'Always save self-destructing media', 'Downloaded right away, before it disappears.')}
        </div>
      </Card>
      <Card title="Background checks">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Look for chats deleted while offline every (hours)">
            <Input
              type="number"
              min={1}
              value={s.detection.reconcileIntervalHours}
              onChange={(e) =>
                set((d) => {
                  d.detection.reconcileIntervalHours = Math.max(1, Number(e.target.value))
                  return d
                })
              }
            />
          </Field>
          <Field label="Check for deleted accounts every (hours)">
            <Input
              type="number"
              min={1}
              value={s.detection.accountSweepIntervalHours}
              onChange={(e) =>
                set((d) => {
                  d.detection.accountSweepIntervalHours = Math.max(1, Number(e.target.value))
                  return d
                })
              }
            />
          </Field>
        </div>
      </Card>
    </>
  )
}

function SecuritySection() {
  const qc = useQueryClient()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const change = useMutation({
    mutationFn: () => api.post('/api/password', { current, next }),
    onSuccess: () => {
      setCurrent('')
      setNext('')
      void qc.invalidateQueries({ queryKey: ['sessions'] }) // the others were signed out
    },
  })
  const sessions = useQuery({
    queryKey: ['sessions'],
    queryFn: () => api.get<{ createdAt: number; expiresAt: number; ip: string | null; userAgent: string | null }[]>('/api/sessions'),
  })
  return (
    <>
      <Card title="Change password">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            change.mutate()
          }}
          className="max-w-sm space-y-4"
        >
          <Field label="Current password">
            <Input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          </Field>
          <Field label="New password" hint="At least 8 characters. Other browsers are signed out; this one stays signed in.">
            <Input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          </Field>
          <ErrorBox error={change.error} />
          {change.isSuccess && <p className="text-sm text-emerald-600">Password changed.</p>}
          <Button type="submit" variant="primary" busy={change.isPending} disabled={!current || next.length < 8}>
            Change password
          </Button>
        </form>
      </Card>
      <Card title="Signed-in browsers">
        {sessions.isPending ? (
          <Loading />
        ) : (
          <ul className="divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
            {sessions.data?.map((s) => (
              <li key={s.createdAt} className="py-2">
                <div className="truncate">{s.userAgent ?? 'Unknown browser'}</div>
                <div className="text-xs text-zinc-500">
                  {s.ip ?? '?'} · signed in {fmtAgo(s.createdAt)} · expires {fmtFull(s.expiresAt)}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  )
}

const THEMES: { value: Theme; title: string; hint: string }[] = [
  { value: 'memphis', title: 'Memphis', hint: 'Bold outlines, loud colours and a few shapes.' },
  { value: 'classic', title: 'Classic', hint: 'Quiet greys and blue.' },
]

function AppearanceSection() {
  const [theme, setTheme] = useTheme()
  return (
    <Card title="Look">
      <p className="mb-4 text-sm text-zinc-500">Applies right away, in this browser only. Light or dark follows your system.</p>
      <div className="grid gap-4 sm:grid-cols-2">
        {THEMES.map((t) => (
          <button
            key={t.value}
            type="button"
            aria-pressed={theme === t.value}
            onClick={() => setTheme(t.value)}
            className="theme-pick rounded-xl text-left ring-1 ring-zinc-300 transition-transform hover:-translate-y-0.5 dark:ring-zinc-700"
          >
            <ThemeSwatch theme={t.value} />
            <span className="block px-4 py-3">
              <span className="block font-semibold">{t.title}</span>
              <span className="block text-xs text-zinc-500">{t.hint}</span>
            </span>
          </button>
        ))}
      </div>
    </Card>
  )
}

/** A tiny picture of each theme, drawn the same whichever one is on. */
function ThemeSwatch({ theme }: { theme: Theme }) {
  if (theme === 'classic')
    return (
      <svg viewBox="0 0 200 90" className="block w-full rounded-t-xl" aria-hidden>
        <rect width="200" height="90" fill="#f4f4f5" />
        <rect width="52" height="90" fill="#fff" />
        <rect x="8" y="12" width="36" height="7" rx="3" fill="#dbeafe" />
        <rect x="8" y="26" width="30" height="5" rx="2.5" fill="#d4d4d8" />
        <rect x="8" y="37" width="33" height="5" rx="2.5" fill="#d4d4d8" />
        <rect x="64" y="14" width="56" height="30" rx="6" fill="#fff" stroke="#e4e4e7" />
        <rect x="128" y="14" width="56" height="30" rx="6" fill="#fff" stroke="#e4e4e7" />
        <rect x="64" y="54" width="70" height="14" rx="7" fill="#fff" stroke="#e4e4e7" />
        <rect x="140" y="70" width="44" height="12" rx="6" fill="#2563eb" />
      </svg>
    )
  return (
    <svg viewBox="0 0 200 90" className="block w-full rounded-t-xl" aria-hidden>
      <rect width="200" height="90" fill="#fff3dc" />
      <circle cx="176" cy="16" r="7" fill="#ff5fa2" opacity=".6" />
      <path d="M96 84q5-7 10 0t10 0t10 0" stroke="#3d5afe" strokeWidth="2.5" fill="none" strokeLinecap="round" opacity=".6" />
      <rect width="52" height="90" fill="#fffdf7" />
      <line x1="52" y1="0" x2="52" y2="90" stroke="#1b1530" strokeWidth="2.5" />
      <circle cx="4" cy="88" r="22" fill="#1fc7b0" stroke="#1b1530" strokeWidth="2" />
      <rect x="8" y="12" width="36" height="9" rx="3" fill="#ffcd3c" stroke="#1b1530" strokeWidth="1.5" transform="rotate(-2 26 16)" />
      <rect x="8" y="28" width="30" height="5" rx="2.5" fill="#1b1530" opacity=".25" />
      <rect x="8" y="39" width="33" height="5" rx="2.5" fill="#1b1530" opacity=".25" />
      <rect x="67" y="17" width="56" height="28" rx="6" fill="#1b1530" />
      <rect x="64" y="14" width="56" height="28" rx="6" fill="#ff5fa2" stroke="#1b1530" strokeWidth="2" />
      <rect x="131" y="17" width="56" height="28" rx="6" fill="#1b1530" />
      <rect x="128" y="14" width="56" height="28" rx="6" fill="#1fc7b0" stroke="#1b1530" strokeWidth="2" />
      <path d="M64 54h64a7 7 0 0 1 7 7v0a7 7 0 0 1-7 7H68a4 4 0 0 1-4-4z" fill="#fffdf7" stroke="#1b1530" strokeWidth="2" />
      <rect x="142" y="72" width="44" height="12" rx="4" fill="#1b1530" />
      <rect x="140" y="70" width="44" height="12" rx="4" fill="#ff5fa2" stroke="#1b1530" strokeWidth="2" />
    </svg>
  )
}
