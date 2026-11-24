import type { AccountDTO, AuthStep, CodeDelivery } from '@safetygram/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Pause, Pencil, Play, Plus, QrCode, UserRound } from 'lucide-react'
import QRCode from 'qrcode'
import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { Badge, Button, Card, Empty, ErrorBox, Field, Input, Modal, PageHeader, Spinner } from '../components/ui'
import { api } from '../lib/api'
import { fmtFull } from '../lib/format'
import { useAppState } from '../lib/state'

function stateBadge(a: AccountDTO) {
  if (a.state === 'paused') return <Badge>paused</Badge>
  if (a.state === 'logged_out') return <Badge tone="red">signed out</Badge>
  if (a.auth.step === 'ready') return <Badge tone="green">logging</Badge>
  if (a.auth.step === 'error') return <Badge tone="red">error</Badge>
  if (a.auth.step === 'starting') return <Badge>starting</Badge>
  return <Badge tone="amber">needs sign-in</Badge>
}

function QrImage({ link }: { link: string }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    void QRCode.toDataURL(link, { width: 240, margin: 1 }).then(setSrc)
  }, [link])
  return src ? <img src={src} alt="Login QR code" className="mx-auto size-60 rounded-lg bg-white p-2" /> : <Spinner />
}

function deliveryText(d: CodeDelivery, phone: string): ReactNode {
  switch (d.type) {
    case 'TelegramMessage':
      return (
        <>
          Telegram sent the code <b>as a message inside the Telegram app</b> on your other devices (phone or desktop), not by SMS. Look for a chat from{' '}
          <b>Telegram</b> (blue check mark) in your chat list.
        </>
      )
    case 'Sms':
      return <>Telegram sent the code by SMS to {phone}.</>
    case 'SmsWord':
      return <>Telegram sent an SMS to {phone} with a word{d.firstLetters ? ` starting with “${d.firstLetters}”` : ''}. Enter that word.</>
    case 'SmsPhrase':
      return <>Telegram sent an SMS to {phone} with a phrase{d.firstLetters ? ` starting with “${d.firstLetters}”` : ''}. Enter that phrase.</>
    case 'Call':
      return <>Telegram is calling {phone} and will read the code out.</>
    case 'FlashCall':
    case 'MissedCall':
      return (
        <>
          Telegram will give {phone} a missed call. Enter the last {d.length || 'few'} digits of the number that called
          {d.phonePrefix ? ` (it starts with ${d.phonePrefix})` : ''}.
        </>
      )
    case 'Fragment':
      return (
        <>
          The code was sent through Fragment.{' '}
          {d.url && (
            <a href={d.url} target="_blank" rel="noreferrer" className="underline">
              Open Fragment
            </a>
          )}
        </>
      )
    default:
      return (
        <>
          Telegram chose a delivery method ({d.type}) that only works in the official mobile apps. Click <b>Resend code</b> to get it another way, or use a QR code.
        </>
      )
  }
}

function CodeHelp({ phone, delivery }: { phone: string; delivery: CodeDelivery }) {
  return <p className="text-sm text-zinc-600 dark:text-zinc-400">{deliveryText(delivery, phone)}</p>
}

const NEXT_LABEL: Record<string, string> = {
  Sms: 'Send by SMS',
  SmsWord: 'Send by SMS',
  SmsPhrase: 'Send by SMS',
  Call: 'Call me',
  FlashCall: 'Call me',
  MissedCall: 'Call me',
  Fragment: 'Send via Fragment',
  TelegramMessage: 'Resend in Telegram',
}

function ResendButton({ next, resendAt, busy, onClick }: { next: CodeDelivery | null; resendAt: number; busy: boolean; onClick: () => void }) {
  const [nowMs, setNowMs] = useState(Date.now())
  useEffect(() => {
    if (nowMs >= resendAt) return
    const t = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(t)
  }, [nowMs, resendAt])
  if (!next) return null
  const wait = Math.ceil((resendAt - nowMs) / 1000)
  return (
    <Button type="button" busy={busy} disabled={wait > 0} onClick={onClick}>
      {NEXT_LABEL[next.type] ?? 'Resend code'}
      {wait > 0 ? ` (${wait}s)` : ''}
    </Button>
  )
}

function AuthFlow({ account }: { account: AccountDTO }) {
  const [value, setValue] = useState('')
  const [changingNumber, setChangingNumber] = useState(false)
  const submit = useMutation({
    mutationFn: (v: { step: string; value: string }) => api.post(`/api/accounts/${account.id}/auth/${v.step}`, { value: v.value }),
    onSuccess: () => setValue(''),
  })
  const auth: AuthStep = account.auth
  const send = (step: string) => (e: FormEvent) => {
    e.preventDefault()
    submit.mutate({ step, value })
  }

  let body: ReactNode
  switch (auth.step) {
    case 'starting':
      body = (
        <div className="flex items-center gap-2 text-sm text-zinc-500">
          <Spinner className="size-4" /> Connecting to Telegram…
        </div>
      )
      break
    case 'phone':
      body = (
        <form onSubmit={send('phone')} className="space-y-3">
          <Field label="Phone number" hint="International format, e.g. +1 555 123 4567. Telegram will send a code to your other devices.">
            <Input autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="+1…" inputMode="tel" />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" busy={submit.isPending} disabled={!value.trim()}>
              Send code
            </Button>
            <Button type="button" onClick={() => submit.mutate({ step: 'qr', value: '' })}>
              <QrCode className="size-4" /> Use a QR code instead
            </Button>
          </div>
        </form>
      )
      break
    case 'qr':
      body = (
        <div className="space-y-3 text-center">
          <QrImage link={auth.link} />
          <p className="text-sm text-zinc-500">On your phone, open Telegram → Settings → Devices → Link Desktop Device, then scan this code.</p>
        </div>
      )
      break
    case 'code':
      body = changingNumber ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            submit.mutate({ step: 'phone', value }, { onSuccess: () => setChangingNumber(false) })
          }}
          className="space-y-3"
        >
          <Field label="Phone number" hint="International format, e.g. +1 555 123 4567.">
            <Input autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="+1…" inputMode="tel" />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" busy={submit.isPending} disabled={!value.trim()}>
              Send code
            </Button>
            <Button type="button" variant="ghost" onClick={() => setChangingNumber(false)}>
              Back
            </Button>
          </div>
        </form>
      ) : (
        <form onSubmit={send('code')} className="space-y-3">
          <CodeHelp phone={auth.phone} delivery={auth.delivery} />
          <Field label={auth.delivery.type === 'SmsWord' ? 'Word from the SMS' : auth.delivery.type === 'SmsPhrase' ? 'Phrase from the SMS' : 'Login code'}>
            <Input
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              inputMode={auth.delivery.type.startsWith('SmsW') || auth.delivery.type === 'SmsPhrase' ? 'text' : 'numeric'}
              autoComplete="one-time-code"
              maxLength={auth.delivery.length || undefined}
              placeholder={auth.delivery.length ? '•'.repeat(auth.delivery.length) : undefined}
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" busy={submit.isPending && submit.variables?.step === 'code'} disabled={!value.trim()}>
              Sign in
            </Button>
            <ResendButton
              next={auth.next}
              resendAt={auth.resendAt}
              busy={submit.isPending && submit.variables?.step === 'resend'}
              onClick={() => submit.mutate({ step: 'resend', value: '' })}
            />
            <Button type="button" variant="ghost" onClick={() => submit.mutate({ step: 'qr', value: '' })}>
              <QrCode className="size-4" /> Use a QR code
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setValue('')
                setChangingNumber(true)
              }}
            >
              Change number
            </Button>
          </div>
        </form>
      )
      break
    case 'password':
      body = (
        <form onSubmit={send('password')} className="space-y-3">
          <Field label="Two-step verification password" hint={auth.hint ? `Hint: ${auth.hint}` : undefined}>
            <Input autoFocus type="password" value={value} onChange={(e) => setValue(e.target.value)} />
          </Field>
          <Button type="submit" variant="primary" busy={submit.isPending} disabled={!value}>
            Continue
          </Button>
        </form>
      )
      break
    case 'email':
      body = (
        <form onSubmit={send('email')} className="space-y-3">
          <Field label="Login email address" hint={auth.pattern ? `Telegram expects ${auth.pattern}` : undefined}>
            <Input autoFocus type="email" value={value} onChange={(e) => setValue(e.target.value)} />
          </Field>
          <Button type="submit" variant="primary" busy={submit.isPending}>
            Continue
          </Button>
        </form>
      )
      break
    case 'email_code':
      body = (
        <form onSubmit={send('email_code')} className="space-y-3">
          <Field label="Code from email">
            <Input autoFocus value={value} onChange={(e) => setValue(e.target.value)} inputMode="numeric" />
          </Field>
          <Button type="submit" variant="primary" busy={submit.isPending}>
            Continue
          </Button>
        </form>
      )
      break
    case 'registration':
      body = <ErrorBox error={new Error('This phone number has no Telegram account. Sign up in an official app first.')} />
      break
    case 'error':
      body = <ErrorBox error={new Error(auth.message)} />
      break
    default:
      body = null
  }
  return (
    <div className="space-y-3 rounded-lg bg-zinc-50 p-4 dark:bg-zinc-800/50">
      {body}
      <ErrorBox error={submit.error} />
    </div>
  )
}

function AccountCard({ account }: { account: AccountDTO }) {
  const qc = useQueryClient()
  const [renaming, setRenaming] = useState(false)
  const [label, setLabel] = useState(account.label)
  const [confirmLogout, setConfirmLogout] = useState(false)
  const action = useMutation({
    mutationFn: (a: 'pause' | 'resume' | 'logout') => api.post(`/api/accounts/${account.id}/${a}`),
    onSuccess: () => {
      setConfirmLogout(false)
      void qc.invalidateQueries({ queryKey: ['accounts'] })
    },
  })
  const rename = useMutation({
    mutationFn: () => api.patch(`/api/accounts/${account.id}`, { label }),
    onSuccess: () => {
      setRenaming(false)
      void qc.invalidateQueries({ queryKey: ['accounts'] })
    },
  })
  const showAuth = account.state !== 'paused' && account.auth.step !== 'ready' && account.auth.step !== 'closed'

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          {account.label} {stateBadge(account)}
        </span>
      }
      actions={
        <div className="flex gap-1">
          <Button size="sm" variant="ghost" onClick={() => setRenaming(true)} title="Rename">
            <Pencil className="size-3.5" />
          </Button>
          {account.state === 'paused' || account.state === 'logged_out' ? (
            <Button size="sm" variant="ghost" busy={action.isPending} onClick={() => action.mutate('resume')}>
              <Play className="size-3.5" /> {account.state === 'logged_out' ? 'Sign in again' : 'Resume'}
            </Button>
          ) : (
            <Button size="sm" variant="ghost" busy={action.isPending} onClick={() => action.mutate('pause')}>
              <Pause className="size-3.5" /> Pause
            </Button>
          )}
          {account.auth.step === 'ready' && (
            <Button size="sm" variant="ghost" onClick={() => setConfirmLogout(true)}>
              Sign out
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4">
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm">
          <dt className="text-zinc-500">Telegram account</dt>
          <dd>{account.displayName ? `${account.displayName}${account.phone ? ` · +${account.phone}` : ''}` : '—'}</dd>
          <dt className="text-zinc-500">Added</dt>
          <dd>{fmtFull(account.createdAt)}</dd>
        </dl>
        {showAuth && <AuthFlow account={account} />}
        <ErrorBox error={action.error} />
      </div>
      <Modal open={renaming} onClose={() => setRenaming(false)} title="Rename account">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            rename.mutate()
          }}
          className="space-y-4"
        >
          <Field label="Label">
            <Input autoFocus value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} />
          </Field>
          <ErrorBox error={rename.error} />
          <div className="flex justify-end">
            <Button type="submit" variant="primary" busy={rename.isPending}>
              Save
            </Button>
          </div>
        </form>
      </Modal>
      <Modal open={confirmLogout} onClose={() => setConfirmLogout(false)} title="Sign out of Telegram?">
        <p className="text-sm">
          Safetygram stops logging this account and ends its Telegram session. Everything already logged stays in the archive. You can sign in again later.
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={() => setConfirmLogout(false)}>Cancel</Button>
          <Button variant="danger" busy={action.isPending} onClick={() => action.mutate('logout')}>
            Sign out
          </Button>
        </div>
      </Modal>
    </Card>
  )
}

export function AccountsPage() {
  const { accounts } = useAppState()
  const qc = useQueryClient()
  const [adding, setAdding] = useState(false)
  const [label, setLabel] = useState('')
  const create = useMutation({
    mutationFn: () => api.post<AccountDTO>('/api/accounts', { label: label || 'My account' }),
    onSuccess: () => {
      setAdding(false)
      setLabel('')
      void qc.invalidateQueries({ queryKey: ['accounts'] })
    },
  })
  return (
    <>
      <PageHeader
        title="Telegram accounts"
        subtitle="Each account is a separate Telegram session, like another linked device."
        actions={
          <Button variant="primary" onClick={() => setAdding(true)}>
            <Plus className="size-4" /> Add account
          </Button>
        }
      />
      {accounts.length === 0 ? (
        <Card>
          <Empty icon={<UserRound className="size-8" />} title="No accounts yet">
            Add your Telegram account to start logging. Safetygram signs in like Telegram Desktop does, and shows up under Settings → Devices.
          </Empty>
        </Card>
      ) : (
        <div className="space-y-4">
          {accounts.map((a) => (
            <AccountCard key={a.id} account={a} />
          ))}
        </div>
      )}
      <Modal open={adding} onClose={() => setAdding(false)} title="Add a Telegram account">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            create.mutate()
          }}
          className="space-y-4"
        >
          <Field label="Label" hint="Just for you, e.g. “Personal” or “Work”.">
            <Input autoFocus value={label} onChange={(e) => setLabel(e.target.value)} placeholder="My account" maxLength={60} />
          </Field>
          <ErrorBox error={create.error} />
          <div className="flex justify-end">
            <Button type="submit" variant="primary" busy={create.isPending}>
              Add and sign in
            </Button>
          </div>
        </form>
      </Modal>
    </>
  )
}
