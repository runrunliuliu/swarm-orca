import type { AgentCustomModelsRead } from '../../shared/agent-custom-models-config'
import { readAgentCustomModels } from '../agent-custom-models-config-reader'
import {
  localGitOptionsForTarget,
  runtimeGitRouteForTarget,
  type RuntimeGitCommandHost
} from './runtime-git-command-target'

/**
 * The executing host's own agent model config for the delivery dialog
 * (issue #250): route 'ssh' reads through that host's relay 'fs.readFile',
 * 'local' reads this host's home — or the WSL home's UNC path when the
 * worktree runs inside a distro.
 *
 * Why a separate module: it is the only generation-command consumer of this
 * read, and the command class is at its max-lines budget.
 */
export async function readAgentCustomModelsForRuntime(
  host: RuntimeGitCommandHost,
  worktreeSelector: string,
  agent: string
): Promise<AgentCustomModelsRead> {
  let target: Awaited<ReturnType<RuntimeGitCommandHost['resolveRuntimeGitTarget']>>
  try {
    target = await host.resolveRuntimeGitTarget(worktreeSelector)
  } catch {
    return { ok: false }
  }
  try {
    const route = runtimeGitRouteForTarget(target)
    if (route.kind === 'ssh') {
      return readAgentCustomModels({ agent, connectionId: route.connectionId })
    }
    return readAgentCustomModels({
      agent,
      wslDistro: localGitOptionsForTarget(target).wslDistro ?? null
    })
  } catch {
    // A 'runtime:'-nested host or an undispatchable route has no read path
    // here; the dialog falls back to catalog ids and manual input.
    return { ok: false }
  }
}

