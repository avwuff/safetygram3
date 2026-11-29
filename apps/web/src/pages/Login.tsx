import { useQueryClient } from '@tanstack/react-query'
import { ShieldCheck } from 'lucide-react'
import { type FormEvent, type ReactNode, useState } from 'react'
import { Button, ErrorBox, Field, Input } from '../components/ui'
import { api } from '../lib/api'

function Shell({ title, subtitle, children }: { title: string; subtitle: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="m-login w-full max-w-sm space-y-6">
        <div className="text-center">
          <ShieldCheck className="m-login-mark mx-auto size-12 text-brand-600" />
          <h1 className="m-title mt-3 text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="mt-1 text-sm text-zinc-500">{subtitle}</p>
        </div>
        <div className="m-card rounded-xl bg-white p-6 shadow-sm ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">{children}</div>
      </div>
    </div>
  )
}

export function LoginPage() {
  const qc = useQueryClient()
  const [password, setPassword] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api.post('/api/login', { password })
      await qc.invalidateQueries()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Shell title="Safetygram" subtitle="Sign in to your archive">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Password">
          <Input type="password" autoFocus autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <ErrorBox error={error} />
        <Button type="submit" variant="primary" busy={busy} className="w-full">
          Sign in
        </Button>
      </form>
    </Shell>
  )
}

export function SetupPage() {
  const qc = useQueryClient()
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (password !== confirm) return setError(new Error('Passwords do not match'))
    setBusy(true)
    setError(null)
    try {
      await api.post('/api/setup', { password })
      await qc.invalidateQueries()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Shell title="Welcome to Safetygram" subtitle="Choose an admin password. It protects your archive and all media.">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Password" hint="At least 8 characters.">
          <Input type="password" autoFocus autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Field label="Confirm password">
          <Input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </Field>
        <ErrorBox error={error} />
        <Button type="submit" variant="primary" busy={busy} className="w-full">
          Continue
        </Button>
      </form>
    </Shell>
  )
}
