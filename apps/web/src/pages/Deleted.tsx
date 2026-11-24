import type { MessageDTO } from '@safetygram/shared'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { MessageLine } from '../components/Message'
import { Button, Empty, Loading, PageHeader } from '../components/ui'
import { api, qs } from '../lib/api'
import { useAppState } from '../lib/state'

interface DeletedPage {
  items: { message: MessageDTO; chatTitle: string }[]
  next: string | null
}

export function DeletedPage() {
  const { accountId } = useAppState()
  const res = useInfiniteQuery({
    queryKey: ['deleted', accountId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.get<DeletedPage>(`/api/deleted${qs({ account: accountId, cursor: pageParam, limit: 50 })}`),
    getNextPageParam: (last) => last.next ?? undefined,
  })
  const items = res.data?.pages.flatMap((p) => p.items) ?? []
  return (
    <>
      <PageHeader title="Deleted messages" subtitle="Messages removed on Telegram, newest deletions first. Click one to see it in context." />
      <div className="rounded-xl bg-white ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
        {res.isPending ? (
          <Loading />
        ) : items.length === 0 ? (
          <Empty icon={<Trash2 className="size-8" />} title="Nothing deleted yet">
            When someone deletes a message or a whole chat, it will show up here, and the message stays readable.
          </Empty>
        ) : (
          <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {items.map((i) => (
              <MessageLine key={i.message.rowid} msg={i.message} chatTitle={i.chatTitle} />
            ))}
            {res.hasNextPage && (
              <div className="flex justify-center p-3">
                <Button busy={res.isFetchingNextPage} onClick={() => void res.fetchNextPage()}>
                  Load more
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </>
  )
}
