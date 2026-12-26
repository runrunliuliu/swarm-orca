import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy, RefreshCw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle
} from '@/components/ui/sheet'
import { translate } from '@/i18n/i18n'
import {
  fetchMentoredPairHistory,
  type MentoredPairHistoryMessage
} from '@/lib/mentor-pair-activity'
import type { MentoredPairRecord } from '@/lib/mentor-pair-state'

function formatPartyLabel(handle: string, pair: MentoredPairRecord): string {
  if (!handle) {
    return '—'
  }
  if (pair.workerHandle && handle === pair.workerHandle) {
    return 'Worker'
  }
  if (pair.mentorHandle && handle === pair.mentorHandle) {
    return 'Mentor'
  }
  if (pair.runId && handle === `run:${pair.runId}`) {
    return 'Run'
  }
  return handle
}

function formatMessageText(message: MentoredPairHistoryMessage, pair: MentoredPairRecord): string {
  const from = formatPartyLabel(message.fromHandle, pair)
  const to = formatPartyLabel(message.toHandle, pair)
  const header = `[${message.createdAt || `#${message.sequence}`}] ${from} -> ${to} (${message.type})`
  const subject = message.subject ? `Subject: ${message.subject}` : ''
  return [header, subject, message.body].filter(Boolean).join('\n')
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard?.writeText(text)
    return true
  } catch {
    return false
  }
}

export function MentorPairHistoryDrawer({
  open,
  onOpenChange,
  worktreeId,
  pair
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  worktreeId: string
  pair: MentoredPairRecord
}): React.JSX.Element {
  return (
    <MentorPairHistoryDrawerContent
      key={`${worktreeId}:${pair.runId ?? ''}`}
      open={open}
      onOpenChange={onOpenChange}
      worktreeId={worktreeId}
      pair={pair}
    />
  )
}

function MentorPairHistoryDrawerContent({
  open,
  onOpenChange,
  worktreeId,
  pair
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  worktreeId: string
  pair: MentoredPairRecord
}): React.JSX.Element {
  const [messages, setMessages] = useState<MentoredPairHistoryMessage[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const requestSeqRef = useRef(0)

  const loadHistory = useCallback(async () => {
    const seq = ++requestSeqRef.current
    if (!pair.runId) {
      setMessages([])
      setLoading(false)
      return
    }
    setLoading(true)
    setError(false)
    try {
      const rows = await fetchMentoredPairHistory(worktreeId, pair)
      if (requestSeqRef.current === seq) {
        setMessages(rows)
      }
    } catch (err) {
      if (requestSeqRef.current === seq) {
        console.warn('Mentored history drawer: failed to load Run messages', err)
        setError(true)
      }
    } finally {
      if (requestSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [pair, worktreeId])

  useEffect(() => {
    if (open) {
      void loadHistory()
    }
    return () => {
      requestSeqRef.current += 1
    }
  }, [open, loadHistory])

  const handleCopy = useCallback(
    async (key: string, text: string) => {
      if (await copyText(text)) {
        setCopiedId(key)
        setTimeout(() => {
          setCopiedId((current) => (current === key ? null : current))
        }, 1500)
      }
    },
    []
  )

  const handleCopyAll = useCallback(() => {
    const transcript = messages.map((msg) => formatMessageText(msg, pair)).join('\n\n---\n\n')
    void handleCopy('__all__', transcript)
  }, [handleCopy, messages, pair])

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right">
        <div className="border-b border-border">
          <SheetHeader>
            <SheetTitle>
              {translate('auto.components.MentoredPairBar.historyTitle', 'Mentored mailbox history')}
            </SheetTitle>
            <SheetDescription>
              {pair.runId
                ? translate(
                    'auto.components.MentoredPairBar.historyDescription',
                    'Read-only timeline for Run {{value0}} ({{value1}} messages).',
                    { value0: pair.runId, value1: messages.length }
                  )
                : translate(
                    'auto.components.MentoredPairBar.historyNoRun',
                    'No Run is recorded for this pair yet.'
                  )}
            </SheetDescription>
            <div className="flex items-center gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={loading || !pair.runId}
                onClick={() => void loadHistory()}
              >
                <RefreshCw />
                {translate('auto.components.MentoredPairBar.historyRefresh', 'Refresh')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={messages.length === 0}
                onClick={handleCopyAll}
              >
                {copiedId === '__all__' ? <Check /> : <Copy />}
                {translate('auto.components.MentoredPairBar.historyCopyAll', 'Copy all')}
              </Button>
            </div>
          </SheetHeader>
        </div>

        <ScrollArea className="flex-1">
          <div className="px-4 py-3">
          {loading && messages.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              {translate('auto.components.MentoredPairBar.historyLoading', 'Loading records…')}
            </p>
          ) : error ? (
            <div className="space-y-2 py-6 text-center">
              <p className="text-xs text-destructive">
                {translate(
                  'auto.components.MentoredPairBar.historyLoadFailed',
                  'Could not load mailbox history for this Run.'
                )}
              </p>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void loadHistory()}
              >
                {translate('auto.components.MentoredPairBar.historyRefresh', 'Refresh')}
              </Button>
            </div>
          ) : messages.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              {translate(
                'auto.components.MentoredPairBar.historyEmpty',
                'No checkpoint messages recorded for this Run yet.'
              )}
            </p>
          ) : (
            <ol className="space-y-3" data-mentored-history-list>
              {messages.map((message) => {
                const fromLabel = formatPartyLabel(message.fromHandle, pair)
                const toLabel = formatPartyLabel(message.toHandle, pair)
                return (
                  <li
                    key={message.id}
                    className="rounded-md border border-border bg-muted/30 p-3 text-xs"
                  >
                    <div className="flex items-center gap-1.5">
                      <Badge variant="secondary">{fromLabel}</Badge>
                      <span className="text-muted-foreground">→</span>
                      <Badge variant="outline">{toLabel}</Badge>
                      <Badge variant="hostContext">{message.type}</Badge>
                      <span className="flex-1" />
                      {message.createdAt ? (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {message.createdAt}
                        </span>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={translate(
                          'auto.components.MentoredPairBar.historyCopyMessage',
                          'Copy message'
                        )}
                        onClick={() =>
                          void handleCopy(message.id, formatMessageText(message, pair))
                        }
                      >
                        {copiedId === message.id ? <Check /> : <Copy />}
                      </Button>
                    </div>
                    {message.subject ? (
                      <div className="mt-1.5 font-medium text-foreground">{message.subject}</div>
                    ) : null}
                    {message.body ? (
                      <pre className="mt-1 font-sans whitespace-pre-wrap break-words text-muted-foreground">
                        {message.body}
                      </pre>
                    ) : null}
                  </li>
                )
              })}
            </ol>
          )}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  )
}
