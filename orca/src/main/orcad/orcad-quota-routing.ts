import { agentHookServer } from '../agent-hooks/server'
import {
  buildPaneLivenessProbe,
  type PaneLivenessStore
} from '../agent-hooks/pane-liveness-probe-install'
import { createHostQuotaRoutingService } from '../quota-routing/host-quota-routing'
import { installAgentQuotaRoutingService } from '../quota-routing/service'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'

/** The hook listener and quota admission must see the same late-bound runtime. */
export function installOrcadQuotaRouting(
  userDataDir: string,
  store: PaneLivenessStore,
  getRuntime: () => InstanceType<typeof OrcaRuntimeService> | null
): void {
  const getPaneLiveness = buildPaneLivenessProbe({ getRuntime, getStore: () => store })
  agentHookServer.setPaneLivenessProbe(getPaneLiveness)
  installAgentQuotaRoutingService(
    createHostQuotaRoutingService({
      userDataDir,
      hooks: agentHookServer,
      getRuntime,
      getPaneLiveness
    })
  )
}
