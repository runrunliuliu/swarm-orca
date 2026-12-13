import type { QuotaRoutingCandidatesResult } from '../../../shared/agent-quota-routing-types'
import type { RuntimeGitContext } from './runtime-git-client-context'
import { callRuntimeRpc, getActiveRuntimeTarget } from './runtime-rpc-client'
import { hasRuntimeRpcErrorCode } from './runtime-rpc-result'
import { toRuntimeWorktreeSelector } from './runtime-worktree-selector'

function unsupportedCandidates(): QuotaRoutingCandidatesResult {
  return { status: 'unsupported', candidates: [] }
}

function failedCandidates(error: unknown): QuotaRoutingCandidatesResult {
  const message = error instanceof Error ? error.message : String(error)
  return { status: 'error', error: message.slice(0, 200), candidates: [] }
}

/**
 * The executing host's unranked quota-routing candidates for the delivery
 * dialog (issue #289). Routing mirrors `readRuntimeAgentCustomModels`:
 *
 * - local target, no `connectionId`: this host's own `quotaRouting:listCandidates`
 *   IPC; a preload that predates the bridge answers `unsupported`.
 * - local target with `connectionId` (SSH workspace): the quota-routing
 *   service only exists inside an Orca host, so the SSH end cannot answer —
 *   `unsupported`, never this desktop's list.
 * - paired runtime: `agent.quota.listCandidates` RPC with the worktree
 *   selector; the remote resolves its own execution route (a nested SSH or
 *   undispatchable host answers `unsupported` itself). `method_not_found`
 *   means an old host → `unsupported`; timeouts and transport failures →
 *   `error` so the caller can offer retry instead of silently degrading.
 */
export async function readRuntimeAgentQuotaRoutingCandidates(
  context: RuntimeGitContext
): Promise<QuotaRoutingCandidatesResult> {
  const target = getActiveRuntimeTarget(context.settings)
  if (target.kind === 'local') {
    if (context.connectionId) {
      return unsupportedCandidates()
    }
    const listCandidates = window.api?.quotaRouting?.listCandidates
    if (typeof listCandidates !== 'function') {
      return unsupportedCandidates()
    }
    try {
      return await listCandidates()
    } catch (error) {
      return failedCandidates(error)
    }
  }
  if (!context.worktreeId) {
    // No selector means nothing to route the read through; the remote's own
    // host-level answer would not prove which host executes this workspace.
    return unsupportedCandidates()
  }
  try {
    return await callRuntimeRpc<QuotaRoutingCandidatesResult>(
      target,
      'agent.quota.listCandidates',
      { worktree: toRuntimeWorktreeSelector(context.worktreeId) },
      { timeoutMs: 15_000 }
    )
  } catch (error) {
    if (hasRuntimeRpcErrorCode(error, 'method_not_found')) {
      return unsupportedCandidates()
    }
    return failedCandidates(error)
  }
}
