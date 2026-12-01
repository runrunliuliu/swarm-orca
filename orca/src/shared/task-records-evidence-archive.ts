import type { ExecutionHostId } from './execution-host'
import { sameEvidenceArchive, type EvidenceArchive } from './evidence-archive'
import type { TaskRecordsState } from './task-records-types'
import {
  replaceBinding,
  type TaskRecordsWriteResult
} from './task-records-updates'

/** Record, correct or clear the delivery's declared evidence archive (issue #109).
 *
 *  A replay is a no-op (the first `declaredAt` stands, so a repeated `worktree set` cannot rewrite
 *  the record), `null` clears back to unknown, and a different declaration replaces it whatever the
 *  clocks say — it is a correction. Absent is not `none`, and nothing here derives a path. */
export function setTaskRecordBindingEvidenceArchive(
  state: TaskRecordsState,
  args: {
    taskId: string
    worktreeId: string
    hostId: ExecutionHostId
    evidenceArchive: EvidenceArchive | null
    now: number
  }
): TaskRecordsWriteResult {
  const record = state.byId[args.taskId]
  const binding = record?.bindings.find(
    (entry) => entry.worktreeId === args.worktreeId && entry.hostId === args.hostId
  )
  if (!record || !binding) {
    return { ok: true, state, changed: false, skipped: 'missing_binding' }
  }
  if (sameEvidenceArchive(binding.evidenceArchive, args.evidenceArchive)) {
    return { ok: true, state, changed: false }
  }
  if (args.evidenceArchive === null) {
    const { evidenceArchive: _cleared, ...rest } = binding
    return replaceBinding(state, record, rest, args.now)
  }
  return replaceBinding(state, record, { ...binding, evidenceArchive: args.evidenceArchive }, args.now)
}
