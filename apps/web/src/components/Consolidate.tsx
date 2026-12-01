import type { ChatDeletePlanDTO, ChatDTO, ChatMergePlanDTO, ClearImportedDTO, IdentityDTO } from '@safetygram/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowLeftRight, Eraser, Merge, Pencil, Search, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { api, qs } from '../lib/api'
import { fmtBytes, fmtListDate, fmtNum, KIND_LABEL } from '../lib/format'
import { Avatar, Badge, Button, cx, ErrorBox, Field, Input, Loading, Modal } from './ui'

/** A person Telegram can't update any more, so the user may name or merge them. */
export function isUnresolved(p: IdentityDTO): boolean {
  return Boolean(p.deletedAt) || p.placeholder || !(p.firstName || p.lastName || p.username)
}

/** Everything that shows names, counts or chat lists may change after a rename or merge. */
function useRefreshAll() {
  const qc = useQueryClient()
  return () => qc.invalidateQueries()
}

// ------------------------------------------------------------------ people

export function RenamePersonModal({ person, open, onClose }: { person: IdentityDTO; open: boolean; onClose: () => void }) {
  const refresh = useRefreshAll()
  const [name, setName] = useState(person.customName ?? '')
  useEffect(() => {
    if (open) setName(person.customName ?? '')
  }, [open, person.customName])
  const save = useMutation({
    mutationFn: (customName: string | null) => api.patch(`/api/users/${person.userId}`, { customName }),
    onSuccess: async () => {
      await refresh()
      onClose()
    },
  })
  const telegramName = [person.firstName, person.lastName].filter(Boolean).join(' ') || (person.username ? `@${person.username}` : null)
  return (
    <Modal open={open} onClose={onClose} title="Rename person">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate(name.trim() || null)
        }}
      >
        <Field
          label="Name to show"
          hint={
            telegramName
              ? `Shown instead of the name Telegram last gave (“${telegramName}”). Leave empty to use that again.`
              : 'Telegram has no name for this person. Leave empty to show their id.'
          }
        >
          <Input autoFocus value={name} maxLength={128} onChange={(e) => setName(e.target.value)} placeholder="e.g. Alex (old account)" />
        </Field>
        <ErrorBox error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Modal>
  )
}

// ------------------------------------------------------------------- chats

export function RenameChatModal({ chat, open, onClose }: { chat: ChatDTO; open: boolean; onClose: () => void }) {
  const refresh = useRefreshAll()
  const [name, setName] = useState(chat.customTitle ?? '')
  useEffect(() => {
    if (open) setName(chat.customTitle ?? '')
  }, [open, chat.customTitle])
  const save = useMutation({
    mutationFn: (customTitle: string | null) => api.patch(`/api/chats/${chat.accountId}/${chat.chatId}`, { customTitle }),
    onSuccess: async () => {
      await refresh()
      onClose()
    },
  })
  return (
    <Modal open={open} onClose={onClose} title="Rename chat">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate(name.trim() || null)
        }}
      >
        <Field
          label="Name to show"
          hint={
            chat.telegramTitle
              ? `Shown instead of the title Telegram last gave (“${chat.telegramTitle}”), which is still recorded. Leave empty to use that again.`
              : 'Telegram gave no title for this chat. Leave empty to show its id.'
          }
        >
          <Input autoFocus value={name} maxLength={128} onChange={(e) => setName(e.target.value)} placeholder="e.g. Climbing club (old group)" />
        </Field>
        <ErrorBox error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Modal>
  )
}

type Person = IdentityDTO & { lastActiveAt: number | null; messageCount: number }

export function MergePersonModal({ person, open, onClose }: { person: IdentityDTO; open: boolean; onClose: () => void }) {
  const refresh = useRefreshAll()
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [target, setTarget] = useState<Person | null>(null)
  useEffect(() => {
    if (open) {
      setQ('')
      setTarget(null)
    }
  }, [open])
  const found = useQuery({
    queryKey: ['users', 'merge-target', q],
    queryFn: () => api.get<Person[]>(`/api/users${qs({ q, limit: 30 })}`),
    enabled: open && q.trim().length > 0,
    placeholderData: (p) => p,
  })
  const merge = useMutation({
    mutationFn: (into: number) => api.post<{ chatsMerged: number; messagesMoved: number }>(`/api/users/${person.userId}/merge`, { into }),
    onSuccess: async (_r, into) => {
      await refresh()
      onClose()
      navigate(`/people/${into}`)
    },
  })
  const candidates = (found.data ?? []).filter((p) => p.userId !== person.userId)
  return (
    <Modal open={open} onClose={onClose} title={`Merge “${person.displayName}” into…`}>
      {!target ? (
        <div className="space-y-3">
          <p className="text-sm text-zinc-500">
            Pick the person this really is. Their messages, chats and name history are combined. A chat with each of them becomes one chat. Later imports
            that mention this {person.placeholder ? 'name' : 'account'} go to the person you pick.
          </p>
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-zinc-400" />
            <Input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, @username, phone or id" className="pl-9" />
          </div>
          {q.trim() && found.isPending ? (
            <Loading />
          ) : (
            <ul className="max-h-80 divide-y divide-zinc-100 overflow-auto dark:divide-zinc-800">
              {candidates.map((p) => (
                <li key={p.userId}>
                  <button
                    type="button"
                    onClick={() => setTarget(p)}
                    className="flex w-full items-center gap-3 px-2 py-2 text-left hover:bg-zinc-50 dark:hover:bg-zinc-800/60"
                  >
                    <Avatar id={p.userId} name={p.displayName} mediaId={p.photoMediaId} deleted={!!p.deletedAt} size={32} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium">{p.displayName}</span>
                        {p.deletedAt && <Badge tone="violet">deleted</Badge>}
                      </div>
                      <div className="truncate text-xs text-zinc-500">
                        {[p.username && `@${p.username}`, p.phone && `+${p.phone}`, `${fmtNum(p.messageCount)} messages`, `ID ${p.userId}`]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    </div>
                  </button>
                </li>
              ))}
              {q.trim() && found.data && candidates.length === 0 && <li className="px-2 py-3 text-sm text-zinc-500">Nobody found.</li>}
            </ul>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          <div className="space-y-2 rounded-lg p-3 ring-1 ring-zinc-200 dark:ring-zinc-800">
            <PersonLine p={person} note="merged away" />
            <ArrowDown className="mx-auto size-4 text-zinc-400" />
            <PersonLine p={target} note="kept" />
          </div>
          <p className="text-sm text-zinc-500">This can't be undone. Messages that were saved twice are combined, and nothing is deleted.</p>
          <ErrorBox error={merge.error} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setTarget(null)}>
              Back
            </Button>
            <Button variant="primary" busy={merge.isPending} onClick={() => merge.mutate(target.userId)}>
              <Merge className="size-4" /> Merge
            </Button>
          </div>
        </div>
      )}
    </Modal>
  )
}

/** Remove what imports put on a person, so their backups can be imported again cleanly. */
export function ClearImportedModal({ person, open, onClose }: { person: IdentityDTO; open: boolean; onClose: () => void }) {
  const refresh = useRefreshAll()
  const navigate = useNavigate()
  const preview = useQuery({
    queryKey: ['clear-imported', person.userId],
    queryFn: () => api.post<ClearImportedDTO>(`/api/users/${person.userId}/clear-imported`, { dryRun: true }),
    enabled: open,
    gcTime: 0,
  })
  const clear = useMutation({
    mutationFn: () => api.post<ClearImportedDTO>(`/api/users/${person.userId}/clear-imported`, {}),
    onSuccess: async (r) => {
      await refresh()
      if (r.personRemoved) navigate('/people')
    },
  })
  useEffect(() => {
    if (open) clear.reset()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  const p = preview.data
  const done = clear.data
  return (
    <Modal open={open} onClose={onClose} title={`Clear imported messages of “${person.displayName}”`}>
      {done ? (
        <div className="space-y-4 text-sm">
          <p>
            Removed {fmtNum(done.messages)} message(s){done.unmerged > 0 && ` and separated ${fmtNum(done.unmerged)} merged person(s)`}. Now import the backups
            below again (“Run again” on the <Link to="/import" className="text-brand-600 underline" onClick={onClose}>Import</Link> page): each person
            and chat comes back under its own record.
          </p>
          <SourceList sources={done.sources} />
          <div className="flex justify-end">
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          <p className="text-zinc-500">
            For fixing a wrong merge, or an import that put several people together. Every message in chats with this person that came only from
            backups is removed, and people merged into them are separated again, so the backups can be imported once more. Messages logged live and
            messages they sent in groups stay.
          </p>
          <ErrorBox error={preview.error ?? clear.error} />
          {preview.isPending ? (
            <Loading />
          ) : (
            p && (
              <>
                <p>
                  {fmtNum(p.messages)} message(s) from backups would be removed
                  {p.unmerged > 0 && `, and ${fmtNum(p.unmerged)} person(s) merged into them separated again`}.
                </p>
                <SourceList sources={p.sources} />
              </>
            )
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="danger" busy={clear.isPending} disabled={!p || (p.messages === 0 && p.unmerged === 0)} onClick={() => clear.mutate()}>
              <Eraser className="size-4" /> Clear
            </Button>
          </div>
        </div>
      )}
    </Modal>
  )
}

function SourceList({ sources }: { sources: ClearImportedDTO['sources'] }) {
  if (!sources.length) return null
  return (
    <ul className="divide-y divide-zinc-100 rounded-lg ring-1 ring-zinc-200 dark:divide-zinc-800 dark:ring-zinc-800">
      {sources.map((s) => (
        <li key={s.id} className="flex items-center gap-2 px-3 py-2">
          <span className="min-w-0 flex-1 truncate" title={s.path ?? undefined}>
            {s.label ?? s.path ?? `Import ${s.id}`}
          </span>
          <span className="shrink-0 text-xs text-zinc-500">{fmtNum(s.messages)} messages</span>
        </li>
      ))}
    </ul>
  )
}

function PersonLine({ p, note }: { p: IdentityDTO; note: string }) {
  return (
    <div className="flex items-center gap-3">
      <Avatar id={p.userId} name={p.displayName} mediaId={p.photoMediaId} deleted={!!p.deletedAt} size={32} />
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{p.displayName}</div>
        <div className="text-xs text-zinc-500">ID {p.userId}</div>
      </div>
      <Badge tone={note === 'kept' ? 'green' : 'zinc'}>{note}</Badge>
    </div>
  )
}

/** Rename (anyone) and merge (only people Telegram no longer updates) buttons for a person. */
export function PersonActions({ person, size = 'sm' }: { person: IdentityDTO; size?: 'sm' | 'md' }) {
  const [rename, setRename] = useState(false)
  const [merge, setMerge] = useState(false)
  const [clear, setClear] = useState(false)
  const unresolved = isUnresolved(person)
  return (
    <>
      <Button size={size} variant="secondary" onClick={() => setRename(true)}>
        <Pencil className="size-3.5" /> {person.customName ? 'Rename' : 'Set name'}
      </Button>
      {unresolved && (
        <Button size={size} variant="secondary" onClick={() => setMerge(true)}>
          <Merge className="size-3.5" /> Merge into…
        </Button>
      )}
      {size === 'md' && (
        <Button size={size} variant="secondary" onClick={() => setClear(true)} title="Remove what imports added here, to import it again">
          <Eraser className="size-3.5" /> Clear imported…
        </Button>
      )}
      <RenamePersonModal person={person} open={rename} onClose={() => setRename(false)} />
      {size === 'md' && <ClearImportedModal person={person} open={clear} onClose={() => setClear(false)} />}
      {unresolved && <MergePersonModal person={person} open={merge} onClose={() => setMerge(false)} />}
    </>
  )
}

// ------------------------------------------------------------------ chats

/**
 * Permanently delete a chat that shouldn't be archived: its messages, history
 * and the files nothing else uses. Asks for the admin password again.
 */
export function DeleteChatModal({ chat, open, onClose }: { chat: { accountId: number; chatId: number; title: string }; open: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [password, setPassword] = useState('')
  useEffect(() => {
    if (open) setPassword('')
  }, [open])
  const plan = useQuery({
    queryKey: ['chat-delete-plan', chat.accountId, chat.chatId],
    queryFn: () => api.get<ChatDeletePlanDTO>(`/api/chats/${chat.accountId}/${chat.chatId}/delete`),
    enabled: open,
    staleTime: 0,
  })
  const del = useMutation({
    mutationFn: () => api.post(`/api/chats/${chat.accountId}/${chat.chatId}/delete`, { password }),
    onSuccess: () => {
      onClose()
      navigate('/chats')
      // Its own queries would only 404 now; everything else (lists, counts, search) changed.
      for (const key of ['chat', 'messages', 'chat-info', 'chat-senders', 'chat-delete-plan']) qc.removeQueries({ queryKey: [key, chat.accountId, chat.chatId] })
      void qc.invalidateQueries()
    },
  })
  const p = plan.data
  return (
    <Modal open={open} onClose={onClose} title={`Permanently delete “${chat.title}”?`}>
      <form
        className="m-danger-zone space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (password) del.mutate()
        }}
      >
        <p className="text-sm">
          This removes the chat from the archive for good, as if it had never been logged. It can’t be undone. The people in it stay (with their other chats).
        </p>
        {plan.isLoading ? (
          <Loading />
        ) : p ? (
          <ul className="m-delete-summary space-y-1 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800 dark:bg-red-500/10 dark:text-red-200">
            <li>
              <b>{fmtNum(p.messages)}</b> messages, with their edit history and alerts
            </li>
            <li>
              <b>{fmtNum(p.mediaRemoved)}</b> files{p.bytesFreed ? <> ({fmtBytes(p.bytesFreed)} freed on disk)</> : null}
            </li>
            {p.mediaKept > 0 && (
              <li className="text-red-700/80 dark:text-red-200/70">
                {fmtNum(p.mediaKept)} {p.mediaKept === 1 ? 'file stays' : 'files stay'}: another chat or a profile photo uses {p.mediaKept === 1 ? 'it' : 'them'} too
              </li>
            )}
            <li>Its name history, settings and merge records</li>
          </ul>
        ) : (
          <ErrorBox error={plan.error} />
        )}
        <p className="text-xs text-zinc-500">
          If Telegram sends a new message in this chat, or you import a backup that has it, it comes back as a new chat. To stop logging it instead, use the chat’s settings.
        </p>
        <Field label="Your Safetygram password">
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
        </Field>
        <ErrorBox error={del.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" busy={del.isPending} disabled={!password || !p}>
            <Trash2 className="size-4" /> Delete permanently
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function MergeChatModal({ chat, open, onClose }: { chat: ChatDTO; open: boolean; onClose: () => void }) {
  const refresh = useRefreshAll()
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [other, setOther] = useState<ChatDTO | null>(null)
  const [keep, setKeep] = useState<number | undefined>(undefined)
  useEffect(() => {
    if (open) {
      setQ('')
      setOther(null)
      setKeep(undefined)
    }
  }, [open])
  const found = useQuery({
    queryKey: ['chats', 'merge-target', chat.accountId, q],
    queryFn: () => api.get<ChatDTO[]>(`/api/chats${qs({ account: chat.accountId, q, limit: 30 })}`),
    enabled: open && !other,
    placeholderData: (p) => p,
  })
  const plan = useQuery({
    queryKey: ['chat-merge-plan', chat.accountId, chat.chatId, other?.chatId, keep],
    queryFn: () => api.get<ChatMergePlanDTO>(`/api/chats/${chat.accountId}/${chat.chatId}/merge${qs({ with: other!.chatId, keep })}`),
    enabled: open && !!other,
  })
  const merge = useMutation({
    mutationFn: () => api.post<{ chat: ChatDTO }>(`/api/chats/${chat.accountId}/${chat.chatId}/merge`, { with: other!.chatId, keep: plan.data?.keep.chatId }),
    onSuccess: async (r) => {
      await refresh()
      onClose()
      navigate(`/chats/${r.chat.accountId}/${r.chat.chatId}`)
    },
  })
  const candidates = (found.data ?? []).filter((c) => c.chatId !== chat.chatId)
  return (
    <Modal open={open} onClose={onClose} title={`Merge “${chat.title}” with another chat`}>
      {!other ? (
        <div className="space-y-3">
          <p className="text-sm text-zinc-500">
            For two copies of the same conversation, for example one from an old import and the one Safetygram logs now. Messages saved in both are combined.
          </p>
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-zinc-400" />
            <Input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats" className="pl-9" />
          </div>
          {found.isPending ? (
            <Loading />
          ) : (
            <ul className="max-h-80 divide-y divide-zinc-100 overflow-auto dark:divide-zinc-800">
              {candidates.map((c) => (
                <li key={c.chatId}>
                  <button type="button" onClick={() => setOther(c)} className="w-full px-2 py-2 text-left hover:bg-zinc-50 dark:hover:bg-zinc-800/60">
                    <ChatLine c={c} />
                  </button>
                </li>
              ))}
              {found.data && candidates.length === 0 && <li className="px-2 py-3 text-sm text-zinc-500">No chats found.</li>}
            </ul>
          )}
        </div>
      ) : plan.isPending ? (
        <Loading />
      ) : plan.error ? (
        <div className="space-y-3">
          <ErrorBox error={plan.error} />
          <Button variant="ghost" onClick={() => setOther(null)}>
            Back
          </Button>
        </div>
      ) : (
        plan.data && (
          <div className="space-y-4">
            <div className="space-y-2 rounded-lg p-3 ring-1 ring-zinc-200 dark:ring-zinc-800">
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <ChatLine c={plan.data.drop} />
                </div>
                <Badge>merged in</Badge>
              </div>
              <div className="flex items-center justify-center gap-2">
                <ArrowDown className="size-4 text-zinc-400" />
                {!plan.data.fixed && (
                  <Button size="sm" variant="ghost" onClick={() => setKeep(plan.data.drop.chatId)} title="Keep the other chat instead">
                    <ArrowLeftRight className="size-3.5" /> Swap
                  </Button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <ChatLine c={plan.data.keep} />
                </div>
                <Badge tone="green">kept</Badge>
              </div>
            </div>
            <p className="text-sm text-zinc-500">
              Keeping “{plan.data.keep.title}” because {plan.data.reason}. Its name, type and settings stay; the other chat's messages move into it. This
              can't be undone.
            </p>
            <ErrorBox error={merge.error} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setOther(null)}>
                Back
              </Button>
              <Button variant="primary" busy={merge.isPending} onClick={() => merge.mutate()}>
                <Merge className="size-4" /> Merge chats
              </Button>
            </div>
          </div>
        )
      )}
    </Modal>
  )
}

function ChatLine({ c }: { c: ChatDTO }) {
  return (
    <div className="flex items-center gap-3">
      <Avatar id={c.chatId} name={c.title} mediaId={c.photoMediaId} deleted={!!c.peer?.deletedAt} size={32} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium">{c.title}</span>
          <Badge>{KIND_LABEL[c.kind]}</Badge>
        </div>
        <div className={cx('truncate text-xs text-zinc-500')}>
          {fmtNum(c.messageCount)} messages{c.lastMessageAt ? ` · last ${fmtListDate(c.lastMessageAt)}` : ''} · ID {c.chatId}
        </div>
      </div>
    </div>
  )
}
