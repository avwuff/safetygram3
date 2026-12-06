import { useQueryClient } from '@tanstack/react-query'
import { ArchiveRestore, BarChart3, Bell, Gauge, Images, LogOut, Menu, MessagesSquare, ScrollText, Search, Settings, ShieldCheck, Trash2, UserRound, Users, Wrench, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigationType } from 'react-router'
import { api } from '../lib/api'
import { isFresh } from '../lib/memory'
import { useAppState } from '../lib/state'
import { useTheme } from '../lib/theme'
import { cx } from './ui'

const NAV = [
  { to: '/', label: 'Overview', icon: Gauge, end: true },
  { to: '/chats', label: 'Chats', icon: MessagesSquare },
  { to: '/search', label: 'Search', icon: Search },
  { to: '/media', label: 'Media', icon: Images },
  { to: '/deleted', label: 'Deleted', icon: Trash2 },
  { to: '/stats', label: 'Stats', icon: BarChart3 },
  { to: '/alerts', label: 'Alerts', icon: Bell },
  { to: '/people', label: 'People', icon: Users },
  { to: '/tools', label: 'Tools', icon: Wrench },
  { to: '/import', label: 'Import', icon: ArchiveRestore },
  { to: '/accounts', label: 'Accounts', icon: UserRound },
  { to: '/settings', label: 'Settings', icon: Settings },
  { to: '/logs', label: 'Logs', icon: ScrollText },
]

export function Layout() {
  const { accounts, accountId, setAccountId, toasts, dismissToast } = useAppState()
  const [open, setOpen] = useState(false)
  const qc = useQueryClient()
  const loc = useLocation()
  const [theme] = useTheme()
  const needsLogin = accounts.some((a) => a.auth.step !== 'ready' && a.state !== 'paused' && a.state !== 'logged_out')

  const logout = async () => {
    await api.post('/api/logout')
    await qc.invalidateQueries({ queryKey: ['session'] })
  }

  const sidebar = (
    <nav className="m-nav flex h-full flex-col gap-1 overflow-y-auto p-3">
      <Link to="/" className="m-logo mb-3 flex items-center gap-2 px-2 py-1 text-lg font-semibold">
        {theme === 'memphis' ? <Shapes /> : <ShieldCheck className="size-6 text-brand-600" />} Safetygram
      </Link>
      {accounts.length > 1 && (
        <select
          value={accountId ?? ''}
          onChange={(e) => setAccountId(e.target.value ? Number(e.target.value) : null)}
          className="m-field mb-2 rounded-lg border-0 bg-zinc-100 px-2 py-1.5 text-sm ring-0 dark:bg-zinc-800"
          aria-label="Account"
        >
          <option value="">All accounts</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
      )}
      {NAV.map(({ to, label, icon: Icon, end }, i) => (
        <NavLink
          key={to}
          to={to}
          // The page's default view, not wherever it was left.
          state={{ fresh: true }}
          end={end}
          onClick={() => setOpen(false)}
          data-c={i % 6}
          className={({ isActive }) =>
            cx(
              'm-navlink flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors',
              isActive ? 'bg-brand-50 text-brand-700 dark:bg-brand-500/15 dark:text-brand-100' : 'text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800',
            )
          }
        >
          <Icon className="m-navicon size-4.5" />
          {label}
          {to === '/accounts' && needsLogin && <span className="ml-auto size-2 rounded-full bg-amber-500" title="An account needs attention" />}
        </NavLink>
      ))}
      <div className="mt-auto">
        <button onClick={logout} className="m-navlink flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800">
          <LogOut className="size-4.5" /> Sign out
        </button>
      </div>
      {theme === 'memphis' && <SidebarArt />}
    </nav>
  )

  // The chat view fills the window; a chat's info page is an ordinary page.
  const fullBleed = loc.pathname.startsWith('/chats') && !loc.pathname.endsWith('/info')

  // A new page (or a sidebar click) starts at the top; Back and Forward leave it to the page to put its place back.
  const mainRef = useRef<HTMLElement>(null)
  const navType = useNavigationType()
  const lastPath = useRef(loc.pathname)
  useLayoutEffect(() => {
    const moved = lastPath.current !== loc.pathname
    lastPath.current = loc.pathname
    if (navType !== 'POP' && (moved || isFresh(loc.state)) && mainRef.current) mainRef.current.scrollTop = 0
  }, [loc.key, loc.pathname, loc.state, navType])

  return (
    <div className="flex h-full">
      <aside className="m-sidebar hidden w-56 shrink-0 border-r border-zinc-200 bg-white lg:block dark:border-zinc-800 dark:bg-zinc-900">{sidebar}</aside>
      {open && (
        <div className="fixed inset-0 z-40 flex lg:hidden" onClick={() => setOpen(false)}>
          <aside className="m-sidebar w-64 bg-white shadow-xl dark:bg-zinc-900" onClick={(e) => e.stopPropagation()}>
            {sidebar}
          </aside>
          <div className="m-scrim flex-1 bg-black/30" />
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="m-topbar flex items-center gap-2 border-b border-zinc-200 bg-white px-3 py-2 lg:hidden dark:border-zinc-800 dark:bg-zinc-900">
          <button onClick={() => setOpen(true)} className="rounded p-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800" aria-label="Menu">
            <Menu className="size-5" />
          </button>
          {theme === 'memphis' ? <Shapes small /> : <ShieldCheck className="size-5 text-brand-600" />}
          <span className="m-logo font-semibold">Safetygram</span>
        </div>
        <main ref={mainRef} className={cx('min-h-0 flex-1', fullBleed ? 'overflow-hidden' : 'overflow-y-auto')}>
          {fullBleed ? (
            <Outlet />
          ) : (
            <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
              <Outlet />
            </div>
          )}
        </main>
      </div>
      <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-80 flex-col gap-2">
        {toasts.map((t) => (
          <div key={t.id} className="m-toast pointer-events-auto rounded-xl bg-zinc-900 p-3 text-sm text-white shadow-lg ring-1 ring-white/10">
            <div className="flex items-start gap-2">
              <Link to={t.link ?? '/alerts'} onClick={() => dismissToast(t.id)} className="flex-1 font-medium hover:underline">
                {t.title}
              </Link>
              <button onClick={() => dismissToast(t.id)} aria-label="Dismiss" className="text-zinc-400 hover:text-white">
                <X className="size-4" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

/** The Memphis logo mark: a few loose shapes. */
function Shapes({ small }: { small?: boolean }) {
  return (
    <svg viewBox="0 0 40 40" className={small ? 'size-6' : 'size-8'} aria-hidden>
      <circle cx="14" cy="15" r="10" fill="var(--m-pink)" stroke="var(--m-line)" strokeWidth="2.5" />
      <path d="M22 36 31 18 39 36Z" fill="var(--m-yellow)" stroke="var(--m-line)" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M3 33c3-4 5 4 8 0s5 4 8 0" fill="none" stroke="var(--m-blue)" strokeWidth="2.5" strokeLinecap="round" />
      <rect x="27" y="3" width="9" height="9" fill="var(--m-teal)" stroke="var(--m-line)" strokeWidth="2.5" transform="rotate(14 31.5 7.5)" />
    </svg>
  )
}

/** Memphis: a row of shapes standing on the bottom edge of the sidebar. */
function SidebarArt() {
  return (
    <svg viewBox="0 0 224 64" className="-mx-3 -mb-3 mt-3 block w-[calc(100%+1.5rem)] shrink-0" preserveAspectRatio="xMidYMax meet" aria-hidden>
      <g stroke="var(--m-line)" strokeWidth="2.5" strokeLinejoin="round">
        <path d="M12 66a32 32 0 0 1 64 0z" fill="var(--m-yellow)" />
        <path d="M28 66a16 16 0 0 1 32 0z" fill="var(--m-pink)" />
        <path d="M138 66l27-44 27 44z" fill="var(--m-teal)" />
        <circle cx="207" cy="24" r="7" fill="var(--m-lilac)" />
        <rect x="196" y="47" width="22" height="8" rx="1.5" fill="var(--m-orange)" transform="rotate(-24 207 51)" />
      </g>
      <g fill="var(--m-line)">
        {[0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => <circle key={`${r}${c}`} cx={92 + c * 9} cy={18 + r * 9} r="2" />))}
      </g>
      <path d="M84 56q8-10 16 0t16 0t16 0" fill="none" stroke="var(--m-blue)" strokeWidth="3.5" strokeLinecap="round" />
    </svg>
  )
}
