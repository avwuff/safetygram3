import { type ChatDTO, type ChatPolicy, MEDIA_KINDS, type MediaPolicy } from '@safetygram/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../lib/api'
import { Button, cx, ErrorBox, Field, Input, Modal, Switch, Tabs } from './ui'

const MB = 1024 * 1024
const KIND_NAMES: Record<string, string> = {
  photo: 'Photos',
  video: 'Videos',
  animation: 'GIFs',
  voice: 'Voice',
  video_note: 'Round videos',
  audio: 'Music',
  document: 'Files',
  sticker: 'Stickers',
}

/** Editor for a media policy (shared by global settings and per-chat overrides). */
export function MediaPolicyEditor({ value, onChange }: { value: MediaPolicy; onChange: (v: MediaPolicy) => void }) {
  const toggleKind = (k: (typeof MEDIA_KINDS)[number]) =>
    onChange({ ...value, kinds: value.kinds.includes(k) ? value.kinds.filter((x) => x !== k) : [...value.kinds, k] })
  return (
    <div className="space-y-4">
      <Switch checked={value.download} onChange={(download) => onChange({ ...value, download })} label="Save media" hint="Download files to disk as they arrive." />
      <div className={cx('space-y-4', !value.download && 'pointer-events-none opacity-40')}>
        <div className="flex flex-wrap gap-1.5">
          {MEDIA_KINDS.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => toggleKind(k)}
              className={cx(
                'rounded-full px-3 py-1 text-xs font-medium ring-1 transition-colors',
                value.kinds.includes(k) ? 'bg-brand-600 text-white ring-brand-600' : 'text-zinc-600 ring-zinc-300 hover:bg-zinc-100 dark:text-zinc-300 dark:ring-zinc-700 dark:hover:bg-zinc-800',
              )}
            >
              {KIND_NAMES[k]}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Max file size (MB)">
            <Input
              type="number"
              min={0}
              value={Math.round(value.maxSizeBytes / MB)}
              onChange={(e) => onChange({ ...value, maxSizeBytes: Math.max(0, Number(e.target.value)) * MB })}
            />
          </Field>
          <Field label="Keep for (days)" hint="Empty = forever">
            <Input
              type="number"
              min={1}
              placeholder="forever"
              value={value.retentionDays ?? ''}
              onChange={(e) => onChange({ ...value, retentionDays: e.target.value ? Math.max(1, Number(e.target.value)) : null })}
            />
          </Field>
        </div>
      </div>
    </div>
  )
}

export function ChatPolicyModal({ open, onClose, chat }: { open: boolean; onClose: () => void; chat: ChatDTO }) {
  const qc = useQueryClient()
  const [mode, setMode] = useState<ChatPolicy['mode']>(chat.policy?.mode ?? 'inherit')
  const [logMessages, setLogMessages] = useState(chat.policy?.logMessages ?? chat.resolved.logMessages)
  const [media, setMedia] = useState<MediaPolicy>(chat.policy?.media ?? chat.resolved.media)
  const [watch, setWatch] = useState(chat.policy?.watch ?? false)
  const personal = chat.kind === 'private' || chat.kind === 'secret'

  const save = useMutation({
    mutationFn: () => {
      const body: ChatPolicy | null =
        mode === 'inherit' && !watch ? null : mode === 'custom' ? { mode, logMessages, media, watch: watch || undefined } : { mode, watch: watch || undefined }
      return api.put<ChatDTO>(`/api/chats/${chat.accountId}/${chat.chatId}/policy`, body)
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['chat', chat.accountId, chat.chatId] })
      void qc.invalidateQueries({ queryKey: ['chats'] })
      void qc.invalidateQueries({ queryKey: ['chatPolicies'] })
      onClose()
    },
  })

  return (
    <Modal open={open} onClose={onClose} title={`Settings for ${chat.title}`}>
      <div className="space-y-5">
        <Tabs
          value={mode}
          onChange={setMode}
          options={[
            { value: 'inherit', label: 'Default' },
            { value: 'custom', label: 'Custom' },
            { value: 'ignore', label: 'Ignore' },
          ]}
        />
        {mode === 'inherit' && (
          <p className="text-sm text-zinc-500">
            Uses the default for this type of chat, set under Settings → Logging & media.
            {chat.resolved.source !== 'chat' &&
              ` Currently: messages ${chat.resolved.logMessages ? 'are logged' : 'are not logged'}, media ${chat.resolved.media.download ? 'is saved' : 'is not saved'}.`}
          </p>
        )}
        {mode === 'ignore' && <p className="text-sm text-zinc-500">Nothing new from this chat will be logged. Messages already logged are kept.</p>}
        {mode === 'custom' && (
          <div className="space-y-5">
            <Switch checked={logMessages} onChange={setLogMessages} label="Log messages" hint="Store every message, edit and deletion." />
            <div className="rounded-lg bg-zinc-50 p-4 dark:bg-zinc-800/50">
              <MediaPolicyEditor value={media} onChange={setMedia} />
            </div>
          </div>
        )}
        {!personal && (
          <Switch
            checked={watch}
            onChange={setWatch}
            label="Alert when members delete their account"
            hint="By default only chat partners and contacts trigger deleted-account alerts."
          />
        )}
        <ErrorBox error={save.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        </div>
      </div>
    </Modal>
  )
}
