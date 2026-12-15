import type { AgentHookPaneLivenessProbe } from '../../shared/agent-hook-pane-identity'
import type { AgentHookServer } from '../agent-hooks/server'
import { collectActiveAgentTerminals, DevinAgentModelResolver } from './agent-model-resolver'
import { collectPoolActivityEvidence } from './pool-activity-evidence'
import { createPtyAgentTerminalResolver, type PtyLiveAgentReader } from './pty-agent-evidence'
import { AgentQuotaRoutingService, type AgentQuotaRoutingServiceDeps } from './service'

type QuotaRuntime = {
  getPtyLiveAgent: PtyLiveAgentReader
  findPtyIdForTerminalHandle(handle: string): string | null
  hasTerminalHandleBinding(handle: string): boolean
  terminalRunFacts: { readLastDrivingInputAt(ptyId: string): number | null | undefined }
}

type HostQuotaRoutingServiceOptions = Omit<
  AgentQuotaRoutingServiceDeps,
  'agentModelResolver' | 'getActiveAgentTerminals' | 'getPtyAgentTerminal' | 'getPoolActivityEvidence'
> & {
  hooks: Pick<AgentHookServer, 'getStatusSnapshot' | 'getStatusSnapshotForPane'>
  getRuntime: () => QuotaRuntime | null | undefined
  getPaneLiveness: AgentHookPaneLivenessProbe
}

/** Desktop and orcad must evaluate the same terminal evidence, including after a restart. */
export function createHostQuotaRoutingService({
  hooks,
  getRuntime,
  getPaneLiveness,
  ...deps
}: HostQuotaRoutingServiceOptions): AgentQuotaRoutingService {
  const agentModelResolver = new DevinAgentModelResolver()
  const service: AgentQuotaRoutingService = new AgentQuotaRoutingService({
    ...deps,
    agentModelResolver,
    getActiveAgentTerminals: () => collectActiveAgentTerminals(hooks.getStatusSnapshot()),
    getPtyAgentTerminal: createPtyAgentTerminalResolver(
      (paneKey) => hooks.getStatusSnapshotForPane(paneKey),
      (ptyId) => getRuntime()?.getPtyLiveAgent(ptyId) ?? null
    ),
    getPoolActivityEvidence: () =>
      collectPoolActivityEvidence({
        getStatusRows: () => hooks.getStatusSnapshot(),
        getCandidates: () => service.getCandidates(),
        modelResolver: agentModelResolver,
        isAutoEvolveRow: (row) => service.autoEvolve.isAutoEvolveLaunchHandle(row.terminalHandle),
        getPaneLiveness,
        hasTerminalHandleBinding: (handle) => getRuntime()?.hasTerminalHandleBinding(handle),
        getLastDrivingInputAt: (row) => {
          const runtime = getRuntime()
          if (!runtime || !row.terminalHandle || row.connectionId) {
            return undefined
          }
          const ptyId = runtime.findPtyIdForTerminalHandle(row.terminalHandle)
          return ptyId ? runtime.terminalRunFacts.readLastDrivingInputAt(ptyId) : undefined
        }
      })
  })
  return service
}
