import type { ExecutionHostId } from '../../shared/execution-host'
import type { TaskWorkbenchDeliverArchiveRootResult } from '../../shared/task-workbench-deliver-archive'
import { resolveGitRouteForHost } from '../providers/execution-host-provider-dispatch'
import { resolveDeliveryArchiveRoot } from '../task-workbench/delivery-archive-root'

const UNCONFIGURED: TaskWorkbenchDeliverArchiveRootResult = { archiveRoot: null }

/** The slice of RuntimeGitCommandHost this read needs; RuntimeGitTarget
 *  satisfies it because only `executionHostId` decides the route. */
export type DeliverArchiveRootHost = {
  resolveRuntimeGitTarget(selector: string): Promise<{ executionHostId: ExecutionHostId }>
}

/**
 * The executing host's delivery evidence archive root for the Deliver launch
 * (issue #328), routed like `readQuotaRoutingCandidatesForRuntime`: the
 * worktree selector resolves which of this host's routes owns execution, and
 * only the `local` route can answer — this process's own deployment env. A
 * nested SSH or `runtime:` route, an unresolvable selector and an unconfigured
 * root all answer `archiveRoot: null`, the fail-closed value the instruction
 * reports as "not supplied"; nothing here guesses a path.
 */
export async function readDeliverArchiveRootForRuntime(
  host: DeliverArchiveRootHost,
  worktreeSelector: string
): Promise<TaskWorkbenchDeliverArchiveRootResult> {
  let route: ReturnType<typeof resolveGitRouteForHost>
  try {
    const target = await host.resolveRuntimeGitTarget(worktreeSelector)
    route = resolveGitRouteForHost(target.executionHostId)
  } catch {
    return UNCONFIGURED
  }
  if (route.kind !== 'local') {
    return UNCONFIGURED
  }
  return { archiveRoot: resolveDeliveryArchiveRoot() }
}
