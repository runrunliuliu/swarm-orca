import type { AgentHookServer } from '../agent-hooks/server'
import type { NetworkProxySettings } from '../../shared/network-proxy'
import {
  collectActiveAgentTerminals,
  collectModelResolverTerminals,
  HostAgentModelResolver
} from './agent-model-resolver'
import { AntigravityModelCatalogResolver } from './antigravity-model-catalog'
import { collectPoolActivityEvidence } from './pool-activity-evidence'
import { probeDevinQuotaWindows } from './devin-quota-prober'
import { AgentQuotaRoutingService, type AgentQuotaRoutingServiceDeps } from './service'

type QuotaRuntime = {
  getLivePtyIdForPaneKey(paneKey: string): string | null | undefined
  getAgentStatusTerminalHandleForPaneKey?(paneKey: string): string | null | undefined
  getLastOutputAt(ptyId: string): number | null | undefined
  terminalRunFacts: { readLastDrivingInputAt(ptyId: string): number | null | undefined }
}

type HostQuotaRoutingServiceOptions = Omit<
  AgentQuotaRoutingServiceDeps,
  | 'agentModelResolver'
  | 'getActiveAgentTerminals'
  | 'getModelResolverTerminals'
  | 'getPoolActivityEvidence'
> & {
  hooks: Pick<AgentHookServer, 'getStatusSnapshot'>
  getRuntime: () => QuotaRuntime | null | undefined
  /** Proxy env for the hidden Devin probe PTY; absent probes run unauthenticated-proxy. */
  getNetworkProxySettings?: () => NetworkProxySettings
}

/** Desktop and orcad must evaluate the same terminal evidence, including after a restart. */
export function createHostQuotaRoutingService({
  hooks,
  getRuntime,
  getNetworkProxySettings,
  ...deps
}: HostQuotaRoutingServiceOptions): AgentQuotaRoutingService {
  const agentModelResolver = new HostAgentModelResolver()
  const antigravityCatalog = new AntigravityModelCatalogResolver()
  const getTerminalHandleForPaneKey = (paneKey: string): string | null | undefined => {
    const runtime = getRuntime()
    if (!runtime || typeof runtime.getLivePtyIdForPaneKey(paneKey) !== 'string') {
      return undefined
    }
    return runtime.getAgentStatusTerminalHandleForPaneKey?.(paneKey)
  }
  const service: AgentQuotaRoutingService = new AgentQuotaRoutingService({
    ...deps,
    agentModelResolver,
    antigravityCatalog,
    probeDevinQuotaWindows:
      deps.probeDevinQuotaWindows ??
      ((signal) =>
        probeDevinQuotaWindows({
          signal,
          userDataPath: deps.userDataDir,
          networkProxySettings: getNetworkProxySettings?.() ?? null
        })),
    getActiveAgentTerminals: () =>
      collectActiveAgentTerminals(hooks.getStatusSnapshot(), getTerminalHandleForPaneKey),
    // Idle `done` rows still feed activity evidence, so the model caches must
    // warm for them too; dead local panes are skipped exactly as evidence
    // collection skips them.
    getModelResolverTerminals: () =>
      collectModelResolverTerminals(hooks.getStatusSnapshot(), (paneKey) => {
        const runtime = getRuntime()
        // No runtime yet cannot answer — undefined keeps the row conservative.
        return runtime ? runtime.getLivePtyIdForPaneKey(paneKey) : undefined
      }),
    getPoolActivityEvidence: (now) =>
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
        getTerminalHandleForPaneKey,
        getLastDrivingInputAt: (ptyId) =>
          getRuntime()?.terminalRunFacts.readLastDrivingInputAt(ptyId),
        getLastOutputAt: (ptyId) => getRuntime()?.getLastOutputAt(ptyId),
        now
      })
  })
  service.startDevinQuotaProbing()
  return service
}
