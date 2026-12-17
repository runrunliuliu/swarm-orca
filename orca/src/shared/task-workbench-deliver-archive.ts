import { z } from 'zod'

/**
 * The read-only answer behind `taskWorkbench.deliverArchiveRoot` (issue #328).
 *
 * The Task Workbench Deliver instruction may name an evidence archive root
 * (`worktree-delivery` §5) only when the *executing* host says it has one:
 * the value is deployment input on that host, never a path the renderer
 * derives. `archiveRoot: null` is the fail-closed answer — unset, unreadable,
 * or a route this host cannot speak for (nested SSH / `runtime:`) — and the
 * instruction then states the root was not supplied instead of guessing.
 */
export const TASK_WORKBENCH_DELIVER_ARCHIVE_ROOT_RPC = 'taskWorkbench.deliverArchiveRoot'

export const TaskWorkbenchDeliverArchiveRootParams = z
  .object({
    worktree: z
      .unknown()
      .transform((v) => (typeof v === 'string' ? v : ''))
      .pipe(z.string().min(1, 'Missing worktree selector'))
  })
  .strict()

export type TaskWorkbenchDeliverArchiveRootResult = {
  archiveRoot: string | null
}
