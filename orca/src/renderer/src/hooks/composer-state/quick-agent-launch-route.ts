import { useAppStore } from '@/store'
import { planAgentSessionLaunch } from '@/lib/agent-session-launch-plan'
import type { AgentLaunchRoute } from '@/lib/agent-launch-routing'
import type { MentoredLaunchRequest } from '@/lib/mentor-launch-prompt'
import { mentoredLaunchRequest } from '@/lib/mentor-launch-prompt'
import type { NewWorkspaceLaunchSelection } from '@/lib/swarm-launch-prompt'
import type { AgentStartupPlan } from '@/lib/tui-agent-startup'
import type { WorktreeCreationRequest } from '@/lib/pending-worktree-creation'
import type { ExecutionHostId } from '../../../../shared/execution-host'
import type { TuiAgent } from '../../../../shared/tui-agent'

export type QuickAgentLaunchResolutionInput = {
  launch: NewWorkspaceLaunchSelection
  agent: TuiAgent | null
  selectedRepoIsGit: boolean
  repoId: string
  ephemeralVmRecipe: WorktreeCreationRequest['ephemeralVmRecipe']
  workspaceRunContext: WorktreeCreationRequest['workspaceRunContext']
  selectedRepoExecutionHostId: ExecutionHostId | null
  deliveredPrompt: string
  promptDelivery: 'draft' | 'auto-submit' | 'submit-after-ready'
  startupPlan: AgentStartupPlan | null
}

export type QuickAgentLaunchResolution = {
  agentLaunchRoute: AgentLaunchRoute
  structuredLaunch: boolean
  mentoredLaunch: MentoredLaunchRequest | undefined
}

/**
 * Decide the agent launch route for a quick create. A Mentored pair must be two
 * TUI terminals — the post-create step binds a Run and pastes role prompts into
 * them — so the structured chat route is never eligible in that mode.
 */
export function resolveQuickAgentLaunch(
  input: QuickAgentLaunchResolutionInput
): QuickAgentLaunchResolution {
  const mentored = input.launch.mode === 'mentored'
  const agentLaunchRoute =
    input.agent !== null && !mentored
      ? planAgentSessionLaunch(useAppStore.getState(), {
          agent: input.agent,
          workspace: {
            kind: input.selectedRepoIsGit ? 'git-worktree' : 'folder',
            repoId: input.repoId,
            executionHostId: input.ephemeralVmRecipe
              ? 'runtime:pending-ephemeral-vm'
              : (input.workspaceRunContext?.hostId ??
                input.selectedRepoExecutionHostId ??
                undefined)
          },
          prompt: input.deliveredPrompt,
          promptDelivery: input.promptDelivery,
          initialSessionOptions: input.startupPlan?.sessionOptions
        }).route
      : 'terminal-tui'
  return {
    agentLaunchRoute,
    structuredLaunch: agentLaunchRoute === 'structured-native-chat',
    mentoredLaunch: mentored ? mentoredLaunchRequest(input.launch.mentored, input.agent) : undefined
  }
}
