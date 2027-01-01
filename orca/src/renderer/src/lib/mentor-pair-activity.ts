import { z } from 'zod'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { useAppStore } from '@/store'
import { runtimeTargetForWorktree } from '@/lib/mentor-pair-launch'
import type { MentoredPairRecord } from '@/lib/mentor-pair-state'

export type MentoredPairHistoryMessage = {
  id: string
  fromHandle: string
  toHandle: string
  type: string
  subject: string
  body: string
  createdAt: string
  sequence: number
  threadId: string | null
  runId: string
}

const rawHistoryMessageSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  from_handle: z.string().optional(),
  to_handle: z.string().optional(),
  type: z.string().optional(),
  subject: z.string().optional(),
  body: z.string().optional(),
  created_at: z.string().optional(),
  sequence: z.number().finite().optional(),
  thread_id: z.string().nullable().optional()
})

export function parseMentoredPairHistoryMessage(raw: unknown): MentoredPairHistoryMessage | null {
  return parseHistoryMessage(raw)
}

function parseHistoryMessage(raw: unknown): MentoredPairHistoryMessage | null {
  const parsed = rawHistoryMessageSchema.safeParse(raw)
  if (!parsed.success) {
    return null
  }
  const row = parsed.data
  return {
    id: row.id,
    fromHandle: row.from_handle ?? '',
    toHandle: row.to_handle ?? '',
    type: row.type ?? 'status',
    subject: row.subject ?? '',
    body: row.body ?? '',
    createdAt: row.created_at ?? '',
    sequence: row.sequence ?? 0,
    threadId: row.thread_id ?? null,
    runId: row.run_id
  }
}

/**
 * Read-only Run mailbox history via `orchestration.inbox --run` (issue #552):
 * works both while the pair is active and after `runUnbind` / app restart,
 * never consumes unread state and never leaks across Runs.
 */
export async function fetchMentoredPairHistory(
  worktreeId: string,
  record: MentoredPairRecord,
  limit = 200
): Promise<MentoredPairHistoryMessage[]> {
  if (!record.runId) {
    return []
  }
  const state = useAppStore.getState()
  const target = record.runtimeTarget ?? runtimeTargetForWorktree(state, worktreeId)
  const result = await callRuntimeRpc<{ messages?: unknown }>(
    target,
    'orchestration.inbox',
    { run: record.runId, limit },
    { timeoutMs: 10_000 }
  )
  const rawList = Array.isArray(result.messages) ? result.messages : []
  return rawList
    .map(parseHistoryMessage)
    .filter((msg): msg is MentoredPairHistoryMessage => msg !== null)
    .sort((a, b) => a.sequence - b.sequence)
}

const RELEASE_NOTICE_SUBJECTS = new Set(['Mentor released', 'Mentor released for delivery'])

export function isMentoredPairReleaseNotice(subject: string): boolean {
  return RELEASE_NOTICE_SUBJECTS.has(subject)
}

/**
 * The collaboration bar's turn counter (issue #389, #552). Active pairs poll
 * `orchestration.check --all` on the Run mailbox (`run:<runId>`); released
 * pairs read the same `run:<runId>` mailbox via `orchestration.inbox --run`
 * (excluding the synthetic release notice) so counts stay consistent across
 * release without tripping `consumer_fenced`.
 *
 * Returns null when the pair cannot answer yet — the bar then shows the status
 * without a number rather than a fabricated 0.
 */
export async function fetchMentoredPairTurnCount(
  worktreeId: string,
  record: MentoredPairRecord
): Promise<number | null> {
  if (!record.runId) {
    return null
  }
  const state = useAppStore.getState()
  const target = record.runtimeTarget ?? runtimeTargetForWorktree(state, worktreeId)
  try {
    if (record.status === 'released' || !record.workerHandle) {
      const result = await callRuntimeRpc<{ count?: unknown; messages?: unknown }>(
        target,
        'orchestration.inbox',
        { run: record.runId, terminal: `run:${record.runId}`, limit: 200 },
        { timeoutMs: 10_000 }
      )
      if (Array.isArray(result.messages)) {
        return result.messages
          .map(parseHistoryMessage)
          .filter(
            (msg): msg is MentoredPairHistoryMessage =>
              msg !== null && !RELEASE_NOTICE_SUBJECTS.has(msg.subject)
          ).length
      }
      return typeof result.count === 'number' && Number.isFinite(result.count) ? result.count : null
    }
    const result = await callRuntimeRpc<{ count?: unknown }>(
      target,
      'orchestration.check',
      { terminal: record.workerHandle, run: record.runId, all: true },
      { timeoutMs: 10_000 }
    )
    return typeof result.count === 'number' && Number.isFinite(result.count) ? result.count : null
  } catch (error) {
    console.warn('Mentored bar: turn count check failed', error)
    return null
  }
}
