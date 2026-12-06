import type { SessionDTO } from '@safetygram/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { Navigate, Route, Routes } from 'react-router'
import { Layout } from './components/Layout'
import { Loading } from './components/ui'
import { api, onUnauthorized } from './lib/api'
import { AppStateProvider } from './lib/state'
import { AccountsPage } from './pages/Accounts'
import { AlertsPage } from './pages/Alerts'
import { ChatInfoPage } from './pages/ChatInfo'
import { ChatsPage } from './pages/Chats'
import { DashboardPage } from './pages/Dashboard'
import { DeletedPage } from './pages/Deleted'
import { ImportPage } from './pages/Import'
import { LoginPage, SetupPage } from './pages/Login'
import { LogsPage } from './pages/Logs'
import { MediaPage } from './pages/Media'
import { PeoplePage, PersonPage } from './pages/People'
import { SearchPage } from './pages/Search'
import { SettingsPage } from './pages/Settings'
import { StatsPage } from './pages/Stats'
import { ToolsPage } from './pages/Tools'

export function App() {
  const qc = useQueryClient()
  const session = useQuery({ queryKey: ['session'], queryFn: () => api.get<SessionDTO>('/api/session') })
  useEffect(() => onUnauthorized(() => void qc.invalidateQueries({ queryKey: ['session'] })), [qc])

  if (session.isPending) return <Loading />
  if (session.data?.setupRequired) return <SetupPage />
  if (!session.data?.authenticated) return <LoginPage />

  return (
    <AppStateProvider>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<DashboardPage />} />
          <Route path="stats" element={<StatsPage />} />
          <Route path="chats" element={<ChatsPage />} />
          <Route path="chats/:account/:chat" element={<ChatsPage />} />
          <Route path="chats/:account/:chat/info" element={<ChatInfoPage />} />
          <Route path="search" element={<SearchPage />} />
          <Route path="media" element={<MediaPage />} />
          <Route path="deleted" element={<DeletedPage />} />
          <Route path="alerts" element={<AlertsPage />} />
          <Route path="people" element={<PeoplePage />} />
          <Route path="people/:id" element={<PersonPage />} />
          <Route path="tools" element={<ToolsPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="accounts" element={<AccountsPage />} />
          <Route path="import" element={<ImportPage />} />
          <Route path="logs" element={<LogsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </AppStateProvider>
  )
}
