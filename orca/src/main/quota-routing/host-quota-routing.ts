import type { AgentHookServer } from '../agent-hooks/server'
import { collectActiveAgentTerminals, DevinAgentModelResolver } from './agent-model-resolver'
import { collectPoolActivityEvidence } from './pool-activity-evidence'
import { createPtyAgentTerminalResolver, type PtyLiveAgentReader } from './pty-agent-evidence'
import { AgentQuotaRoutingService, type AgentQuotaRoutingServiceDeps } from './service'

type QuotaRuntime = {
  getPtyLiveAgent: PtyLiveAgentReader
  getLivePtyIdForPaneKey(paneKey: string): string | null | undefined
  getLastOutputAt(ptyId: string): number | null | undefined
  terminalRunFacts: { readLastDrivingInputAt(ptyId: string): number | null | undefined }
}

type HostQuotaRoutingServiceOptions = Omit<
  AgentQuotaRoutingServiceDeps,
  | 'agentModelResolver'
  | 'getActiveAgentTerminals'
  | 'getPtyAgentTerminal'
  | 'getPoolActivityEvidence'
> & {
  hooks: Pick<AgentHookServer, 'getStatusSnapshot' | 'getStatusSnapshotForPane'>
  getRuntime: () => QuotaRuntime | null | undefined
}

/** Desktop and orcad must evaluate the same terminal evidence, including after a restart. */
export function createHostQuotaRoutingService({
  hooks,
  getRuntime,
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
        getLivePtyIdForPaneKey: (paneKey) => {
          const runtime = getRuntime()
          // No runtime yet cannot answer — undefined keeps the pool held.
          return runtime ? runtime.getLivePtyIdForPaneKey(paneKey) : undefined
        },
        getLastDrivingInputAt: (ptyId) =>
          getRuntime()?.terminalRunFacts.readLastDrivingInputAt(ptyId),
        getLastOutputAt: (ptyId) => getRuntime()?.getLastOutputAt(ptyId)
      })
  })
  return service
}
