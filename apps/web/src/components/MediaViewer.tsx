import type { MediaDTO } from '@safetygram/shared'
import { Download, ExternalLink, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { fmtBytes } from '../lib/format'

/** The URL that saves a media file (named, with an extension) instead of showing it. */
export function downloadUrl(m: MediaDTO): string {
  return `${m.url}?download`
}

/** A photo shown full screen over the app, with a download button. Esc or a click outside closes it. */
export function PhotoViewer({ media, caption, onClose }: { media: MediaDTO; caption?: string | null; onClose: () => void }) {
  const [zoom, setZoom] = useState(false)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = overflow
    }
  }, [onClose])
  const btn = 'rounded-full p-2 text-white/80 hover:bg-white/15 hover:text-white'
  // On the page itself, so nothing in the chat (scrolling, transforms) clips it.
  return createPortal(
    <div className="fixed inset-0 z-50 flex flex-col bg-black/90" onClick={onClose} role="dialog" aria-modal="true">
      <div className="flex shrink-0 items-center gap-2 px-4 py-3 text-sm text-white/70" onClick={(e) => e.stopPropagation()}>
        <span className="truncate">
          {media.fileName ?? 'Photo'}
          {media.width && media.height ? ` · ${media.width}×${media.height}` : ''}
          {media.size ? ` · ${fmtBytes(media.size)}` : ''}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <a href={downloadUrl(media)} className={btn} title="Download">
            <Download className="size-5" />
          </a>
          <a href={media.url!} target="_blank" rel="noreferrer" className={btn} title="Open in a new tab">
            <ExternalLink className="size-5" />
          </a>
          <button type="button" onClick={onClose} className={btn} title="Close (Esc)" aria-label="Close">
            <X className="size-5" />
          </button>
        </div>
      </div>
      <div className={zoom ? 'min-h-0 flex-1 overflow-auto' : 'flex min-h-0 flex-1 items-center justify-center p-4'}>
        <img
          src={media.url!}
          alt=""
          onClick={(e) => {
            e.stopPropagation()
            setZoom((z) => !z)
          }}
          className={zoom ? 'max-w-none cursor-zoom-out' : 'max-h-full max-w-full cursor-zoom-in object-contain'}
          title={zoom ? 'Fit to screen' : 'Actual size'}
        />
      </div>
      {caption && (
        <div className="shrink-0 px-6 pb-4 text-center text-sm whitespace-pre-wrap text-white/85" onClick={(e) => e.stopPropagation()}>
          {caption}
        </div>
      )}
    </div>,
    document.body,
  )
}
