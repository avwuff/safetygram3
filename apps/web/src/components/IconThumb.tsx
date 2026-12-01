import type { MediaDTO } from '@safetygram/shared'
import { useState } from 'react'
import { PhotoViewer } from './MediaViewer'
import { Avatar } from './ui'

/**
 * A small round picture of a chat or profile photo from its history; a click
 * shows it large. A photo whose file wasn't kept shows the initials instead.
 */
export function IconThumb({ id, name, mediaId, size = 32, caption }: { id: number; name: string; mediaId: number | null; size?: number; caption?: string | null }) {
  const [open, setOpen] = useState(false)
  const [missing, setMissing] = useState(false)
  if (!mediaId || missing) return <Avatar id={id} name={name} size={size} />
  const media: MediaDTO = {
    id: mediaId,
    role: 'main',
    kind: 'chat_photo',
    state: 'stored',
    mime: 'image/jpeg',
    size: null,
    width: null,
    height: null,
    duration: null,
    fileName: null,
    url: `/media/${mediaId}`,
    ref: null,
  }
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="inline-flex shrink-0 cursor-zoom-in rounded-full" title="View" style={{ width: size, height: size }}>
        <img src={media.url!} alt="" loading="lazy" onError={() => setMissing(true)} className="m-avatar size-full rounded-full object-cover" />
      </button>
      {open && <PhotoViewer media={media} caption={caption} onClose={() => setOpen(false)} />}
    </>
  )
}
