import React from 'react'
import type { MentoredPairHistoryMessage } from '@/lib/mentor-pair-activity'
import { parseRunMailboxMessages } from '@/lib/run-mailbox-messages'

export type RunInboxCall = (args: { run: string; limit?: number }) => Promise<{
  messages?: unknown
}>

export type RunMailboxState = {
  /** The Run this state belongs to; `null` only before the first read. */
  runId: string | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  messages: MentoredPairHistoryMessage[]
  error: string | null
  stale: boolean
  observedAt: string | null
}

const MAILBOX_LIMIT = 200

const IDLE: RunMailboxState = {
  runId: null,
  status: 'idle',
  messages: [],
  error: null,
  stale: false,
  observedAt: null
}

export function useRunMailbox(
  callInbox: RunInboxCall,
  runId: string | null
): { mailbox: RunMailboxState; refresh: () => Promise<void> } {
  const [mailbox, setMailbox] = React.useState<RunMailboxState>(IDLE)
  const requestSeq = React.useRef(0)

  const refresh = React.useCallback(async () => {
    const seq = ++requestSeq.current
    if (!runId) {
      setMailbox(IDLE)
      return
    }
    setMailbox((current) =>
      current.runId === runId
        ? { ...current, status: 'loading', error: null }
        : { ...IDLE, runId, status: 'loading' }
    )
    try {
      const result = await callInbox({ run: runId, limit: MAILBOX_LIMIT })
      if (requestSeq.current !== seq) {
        return
      }
      setMailbox({
        runId,
        status: 'ready',
        messages: parseRunMailboxMessages(result, runId),
        error: null,
        stale: false,
        observedAt: new Date().toISOString()
      })
    } catch (error) {
      if (requestSeq.current !== seq) {
        return
      }
      setMailbox((current) =>
        current.runId === runId
          ? {
              ...current,
              status: 'error',
              error: error instanceof Error ? error.message : String(error),
              stale: current.messages.length > 0
            }
          : {
              ...IDLE,
              runId,
              status: 'error',
              error: error instanceof Error ? error.message : String(error)
            }
      )
    }
  }, [callInbox, runId])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  const visibleMailbox: RunMailboxState =
    runId !== null && mailbox.runId === runId
      ? mailbox
      : { ...IDLE, runId, status: runId ? 'loading' : 'idle' }

  return { mailbox: visibleMailbox, refresh }
}
