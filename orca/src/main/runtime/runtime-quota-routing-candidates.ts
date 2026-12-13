import type { ExecutionHostId } from '../../shared/execution-host'
import type { QuotaRoutingCandidatesResult } from '../../shared/agent-quota-routing-types'
import { getInstalledAgentQuotaRoutingService } from '../quota-routing/service'
import { resolveGitRouteForHost } from '../providers/execution-host-provider-dispatch'

const UNSUPPORTED: QuotaRoutingCandidatesResult = { status: 'unsupported', candidates: [] }

/** The slice of RuntimeGitCommandHost this read needs; RuntimeGitTarget
 *  satisfies it because only `executionHostId` decides the route. */
export type QuotaRoutingCandidatesHost = {
  resolveRuntimeGitTarget(selector: string): Promise<{ executionHostId: ExecutionHostId }>
}

/**
 * The executing host's quota-routing candidates for the delivery dialog
 * (issue #289), routed like `readAgentCustomModelsForRuntime`: the worktree
 * selector resolves which of this host's routes owns execution. Only the
 * `local` route can answer — a nested SSH or `runtime:` host runs no Orca
 * quota-routing service reachable from here — so every other route reports
 * `unsupported` rather than borrowing this host's config.
 */
export async function readQuotaRoutingCandidatesForRuntime(
  host: QuotaRoutingCandidatesHost,
  worktreeSelector: string
): Promise<QuotaRoutingCandidatesResult> {
  let route: ReturnType<typeof resolveGitRouteForHost>
  try {
    const target = await host.resolveRuntimeGitTarget(worktreeSelector)
    route = resolveGitRouteForHost(target.executionHostId)
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
      candidates: []
    }
  }
  if (route.kind !== 'local') {
    return UNSUPPORTED
  }
  const service = getInstalledAgentQuotaRoutingService()
  return service ? service.listCandidates() : { status: 'missing', candidates: [] }
}
