import type { ChatDTO, ChatSenderDTO, MarkOwnerResultDTO } from '@safetygram/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { fmtNum } from '../lib/format'
import { Avatar, Badge, Button, cx, ErrorBox, Loading, Modal } from './ui'

/**
 * Tell which senders of an imported chat are you, when the import couldn't
 * (e.g. you were under another name then, or several). Their messages become
 * yours.
 */
export function OwnerModal({ chat, open, onClose }: { chat: ChatDTO; open: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const [picked, setPicked] = useState<Set<number>>(new Set())
  useEffect(() => {
    if (open) setPicked(new Set())
  }, [open])
  const senders = useQuery({
    queryKey: ['chat-senders', chat.accountId, chat.chatId],
    enabled: open,
    queryFn: () => api.get<ChatSenderDTO[]>(`/api/chats/${chat.accountId}/${chat.chatId}/senders`),
  })
  const save = useMutation({
    mutationFn: () => api.post<MarkOwnerResultDTO>(`/api/chats/${chat.accountId}/${chat.chatId}/owner`, { userIds: [...picked] }),
    onSuccess: () => qc.invalidateQueries(),
  })
  const toggle = (id: number) =>
    setPicked((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  const isGroup = chat.kind === 'basic_group'
  const close = () => {
    save.reset()
    onClose()
  }

  return (
    <Modal open={open} onClose={close} title="Which of these is you?">
      {save.data ? (
        <div className="space-y-3 text-sm">
          <p>
            {fmtNum(save.data.messages)} message{save.data.messages === 1 ? ' is' : 's are'} now shown as yours.
            {save.data.merged > 0 && ` ${fmtNum(save.data.merged)} name${save.data.merged === 1 ? ' was' : 's were'} added to your own name history, so importing this backup again recognizes you.`}
          </p>
          {save.data.personal && (
            <p>
              This is now a personal chat. If you have another copy of it (for example the one Telegram logs), merge the two with the merge button at the top of
              the chat.
            </p>
          )}
          <div className="flex justify-end">
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-zinc-500">
            {isGroup
              ? 'This chat was imported as a group because Safetygram couldn’t tell which name in it is yours. Pick every name that is you (you may have been renamed). If one person is left, it becomes a personal chat with them.'
              : 'Some messages here are from someone who is neither you nor the other person: usually you, under a name an import didn’t recognize. Pick every name that is you.'}
          </p>
          <ErrorBox error={senders.error ?? save.error} />
          {senders.isPending ? (
            <Loading />
          ) : (
            <ul className="max-h-[50vh] space-y-1 overflow-y-auto">
              {(senders.data ?? []).map((s) => {
                const fixed = s.isOwner || s.isPeer
                const on = s.isOwner || picked.has(s.person.userId)
                return (
                  <li key={s.person.userId}>
                    <label className={cx('flex gap-3 rounded-lg p-2', fixed ? 'opacity-70' : 'cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/60')}>
                      <input type="checkbox" className="mt-2.5 rounded" checked={on} disabled={fixed} onChange={() => toggle(s.person.userId)} />
                      <Avatar id={s.person.userId} name={s.person.displayName} mediaId={s.person.photoMediaId} size={36} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium">{s.person.displayName}</span>
                          {s.isOwner && <Badge tone="blue">you</Badge>}
                          {s.isPeer && <Badge>the other person</Badge>}
                          {s.person.placeholder && <Badge tone="amber">from an import</Badge>}
                        </div>
                        <div className="text-xs text-zinc-500">
                          {fmtNum(s.messageCount)} message{s.messageCount === 1 ? '' : 's'}
                        </div>
                        {s.samples.map((t, i) => (
                          <div key={i} className="truncate text-xs text-zinc-600 italic dark:text-zinc-400">
                            “{t}”
                          </div>
                        ))}
                      </div>
                    </label>
                  </li>
                )
              })}
            </ul>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button variant="primary" busy={save.isPending} disabled={picked.size === 0} onClick={() => save.mutate()}>
              These are me
            </Button>
          </div>
        </div>
      )}
    </Modal>
  )
}
