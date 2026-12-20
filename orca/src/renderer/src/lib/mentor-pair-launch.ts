import { useAppStore } from '@/store'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import type { RuntimeClientTarget } from '@/runtime/runtime-rpc-client'
import { getRuntimeEnvironmentIdForWorktree } from '@/lib/worktree-runtime-owner'
import { toHostSessionTabId, toWebTerminalSurfaceTabId } from '@/runtime/web-terminal-surface-id'
import { launchAgentInNewTab } from '@/lib/launch-agent-in-new-tab'
import { deliverSubmittedLaunchPromptWhenReady } from '@/lib/swarm-launch-prompt-delivery'
import { reportAgentPromptDeliveryFailure } from '@/lib/agent-prompt-delivery-failure'
import { buildMentoredLaunchPrompt } from '@/lib/mentor-launch-prompt'
import { adoptAgentSessionLaunchVerdict } from '@/lib/agent-session-launch-plan'
import type { WorktreeCreationRequest } from '@/lib/pending-worktree-creation'
import type {
  RuntimeTerminalListResult,
  RuntimeTerminalSummary
} from '../../../shared/runtime-terminal-contracts'
import type { TuiAgent } from '../../../shared/tui-agent'

const TERMINAL_POLL_INTERVAL_MS = 500
const WORKER_TERMINAL_WAIT_MS = 60_000
const MENTOR_TERMINAL_WAIT_MS = 30_000
const RUN_CREATE_TIMEOUT_MS = 15_000

type AppStoreSnapshot = ReturnType<typeof useAppStore.getState>

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function runtimeTargetForWorktree(
  state: AppStoreSnapshot,
  worktreeId: string
): RuntimeClientTarget {
  const environmentId = getRuntimeEnvironmentIdForWorktree(state, worktreeId)
  return environmentId ? { kind: 'environment', environmentId } : { kind: 'local' }
}

async function listWorktreeTerminals(
  target: RuntimeClientTarget,
  worktreeId: string
): Promise<RuntimeTerminalSummary[]> {
  const result = await callRuntimeRpc<RuntimeTerminalListResult>(
    target,
    'terminal.list',
    { worktree: worktreeId, limit: 100, includeVisualLayouts: false },
    { timeoutMs: 10_000 }
  )
  return result.terminals ?? []
}

function terminalMatchesAgent(terminal: RuntimeTerminalSummary, agent: TuiAgent): boolean {
  return terminal.agentIdentity === agent
}

/** The renderer tab the Worker agent runs in, mirroring the seed resolver's order. */
function resolveWorkerTab(
  state: AppStoreSnapshot,
  args: {
    agent: TuiAgent
    worktreeId: string
    primaryTabId: string | null
    startupTerminalTabId?: string
    backendSpawned: boolean
  }
): { tabId: string | null; hostTabId: string | null } {
  const worktreeTabs = state.tabsByWorktree[args.worktreeId] ?? []
  const stamped = worktreeTabs.find((tab) => tab.launchAgent === args.agent)
  const backendTabId =
    args.backendSpawned && args.startupTerminalTabId
      ? getRuntimeEnvironmentIdForWorktree(state, args.worktreeId)
        ? toWebTerminalSurfaceTabId(args.startupTerminalTabId)
        : args.startupTerminalTabId
      : null
  const rendererTabId =
    (backendTabId ?? stamped?.id) ??
    args.primaryTabId ??
    args.startupTerminalTabId ??
    null
  return {
    tabId: rendererTabId,
    hostTabId: rendererTabId ? toHostSessionTabId(rendererTabId) : null
  }
}

async function waitForTerminal(args: {
  target: RuntimeClientTarget
  worktreeId: string
  agent: TuiAgent
  hostTabId: string | null
  /** Handles already claimed by the other role — never matched by agent fallback. */
  excludeHandles?: ReadonlySet<string>
  timeoutMs: number
}): Promise<RuntimeTerminalSummary | null> {
  const deadline = Date.now() + args.timeoutMs
  for (;;) {
    try {
      const terminals = await listWorktreeTerminals(args.target, args.worktreeId)
      const candidates = terminals.filter(
        (terminal) =>
          terminal.connected &&
          terminal.ptyId !== null &&
          !args.excludeHandles?.has(terminal.handle)
      )
      const byTab = args.hostTabId
        ? candidates.find((terminal) => terminal.tabId === args.hostTabId)
        : undefined
      if (byTab) {
        return byTab
      }
      const byAgent = candidates.filter((terminal) => terminalMatchesAgent(terminal, args.agent))
      if (byAgent.length > 0) {
        return byAgent.at(-1)!
      }
    } catch (error) {
      console.warn('Mentored launch: terminal.list failed while waiting for a pane', error)
    }
    if (Date.now() >= deadline) {
      return null
    }
    await sleep(TERMINAL_POLL_INTERVAL_MS)
  }
}

function promptContext(request: WorktreeCreationRequest): {
  issueUrl: string | null
  repoPath: string | null
  baseRef: string | null
  note: string
} {
  const state = useAppStore.getState()
  const repo = state.repos.find((candidate) => candidate.id === request.repoId)
  return {
    issueUrl: request.linkedWorkItem?.url ?? null,
    repoPath: request.workspaceRunContext?.path ?? repo?.path ?? null,
    baseRef: request.baseBranch ?? null,
    note: request.note
  }
}

/**
 * The Mentored post-create step: bind a lightweight Run to the Worker pane,
 * open the Mentor TUI beside it, then hand each pane its role prompt.
 *
 * Everything here is best-effort on top of an already-created workspace: a
 * missing terminal, a refused Run or a failed paste degrades to "the pair
 * did not fully start" with a warning, never to a rolled-back worktree. Both
 * prompts are composed only after the Run id and both handles exist, which is
 * why they cannot ride the create request itself.
 */
export async function launchMentoredPairAfterCreate(args: {
  request: WorktreeCreationRequest
  worktreeId: string
  primaryTabId: string | null
  startupTerminalTabId?: string
  backendSpawned: boolean
}): Promise<void> {
  const { request, worktreeId } = args
  const workerAgent = request.agent
  const mentored = request.mentoredLaunch
  if (!workerAgent || !mentored) {
    return
  }
  const state = useAppStore.getState()
  const target = runtimeTargetForWorktree(state, worktreeId)
  const context = promptContext(request)

  const workerTabArgs = {
    agent: workerAgent,
    worktreeId,
    primaryTabId: args.primaryTabId,
    startupTerminalTabId: args.startupTerminalTabId,
    backendSpawned: args.backendSpawned
  }
  let workerTab = resolveWorkerTab(state, workerTabArgs)
  const workerTerminal = await waitForTerminal({
    target,
    worktreeId,
    agent: workerAgent,
    hostTabId: workerTab.hostTabId,
    timeoutMs: WORKER_TERMINAL_WAIT_MS
  })
  if (!workerTerminal?.handle) {
    console.warn('Mentored launch: Worker terminal never appeared; skipping pair setup')
    return
  }

  let runId: string | null = null
  try {
    const created = await callRuntimeRpc<{ run?: { id?: string } }>(
      target,
      'orchestration.runCreate',
      {
        objective: `Mentored pair: ${request.name}`,
        from: workerTerminal.handle
      },
      { timeoutMs: RUN_CREATE_TIMEOUT_MS }
    )
    runId = created.run?.id ?? null
  } catch (error) {
    console.warn('Mentored launch: orchestration.runCreate failed', error)
  }
  if (!runId) {
    return
  }

  const mentorPrompt = buildMentoredLaunchPrompt({
    role: 'mentor',
    runId,
    peerHandle: workerTerminal.handle,
    issueUrl: context.issueUrl,
    repoPath: context.repoPath,
    baseRef: context.baseRef,
    note: context.note
  })

  // Why a forced verdict: the pair contract is two TUI terminals, but the
  // user's chat-by-default settings would otherwise open the Mentor as a
  // structured session with no pane to paste into.
  const mentorSessionPlan = adoptAgentSessionLaunchVerdict({
    route: 'terminal-tui',
    agent: mentored.mentorAgent,
    worktreeId,
    prompt: mentorPrompt,
    promptDelivery: 'submit-after-ready'
  })

  // Why a fresh snapshot: the waits and the Run create above can span seconds,
  // and the Worker tab/group may only be stamped into the store while they run.
  // Reading the pre-await snapshot here would drop the split and the Worker
  // prompt delivery.
  const freshState = useAppStore.getState()
  workerTab = resolveWorkerTab(freshState, workerTabArgs)

  const workerUnifiedTab = workerTab.tabId
    ? (freshState.unifiedTabsByWorktree?.[worktreeId] ?? []).find(
        (tab) =>
          tab.id === workerTab.tabId ||
          (workerTab.hostTabId !== null && toHostSessionTabId(tab.id) === workerTab.hostTabId)
      )
    : undefined
  const workerUnifiedGroupId =
    workerUnifiedTab?.groupId ?? freshState.activeGroupIdByWorktree[worktreeId]

  let mentorGroupId: string | undefined = workerUnifiedGroupId
  if (mentored.layout === 'split' && workerUnifiedGroupId) {
    mentorGroupId =
      freshState.createEmptySplitGroup(worktreeId, workerUnifiedGroupId, 'right') ??
      workerUnifiedGroupId
  }

  const mentorLaunch = launchAgentInNewTab({
    agent: mentored.mentorAgent,
    worktreeId,
    ...(mentorGroupId ? { groupId: mentorGroupId } : {}),
    ...(mentored.mentorModel ? { model: mentored.mentorModel } : {}),
    prompt: mentorPrompt,
    promptDelivery: 'submit-after-ready',
    launchSource: 'new_workspace_composer',
    agentSessionLaunchPlan: mentorSessionPlan
  })
  if (!mentorLaunch) {
    console.warn('Mentored launch: Mentor agent launch returned no surface')
    return
  }
  if (mentorLaunch.promptDeliveryResult) {
    void mentorLaunch.promptDeliveryResult
      .then((delivery) => {
        if (!delivery.delivered && !delivery.failureNotified) {
          reportAgentPromptDeliveryFailure(mentored.mentorAgent)
        }
      })
      .catch((error: unknown) => {
        console.warn('Mentored launch: Mentor prompt delivery failed', error)
        reportAgentPromptDeliveryFailure(mentored.mentorAgent)
      })
  }

  const mentorHostTabId =
    mentorLaunch.surface.kind === 'local-terminal'
      ? toHostSessionTabId(mentorLaunch.surface.tabId)
      : null
  const mentorTerminal = await waitForTerminal({
    target,
    worktreeId,
    agent: mentored.mentorAgent,
    hostTabId: mentorHostTabId,
    excludeHandles: new Set([workerTerminal.handle]),
    timeoutMs: MENTOR_TERMINAL_WAIT_MS
  })
  if (!mentorTerminal?.handle || !mentorTerminal.ptyId || !workerTerminal.ptyId) {
    console.warn('Mentored launch: Mentor terminal never appeared; Worker prompt skipped')
    return
  }

  if (!workerTab.tabId) {
    console.warn('Mentored launch: no renderer tab for the Worker pane; prompt skipped')
    return
  }
  const workerPrompt = buildMentoredLaunchPrompt({
    role: 'worker',
    runId,
    peerHandle: mentorTerminal.handle,
    issueUrl: context.issueUrl,
    repoPath: context.repoPath,
    baseRef: context.baseRef,
    note: context.note
  })
  await deliverSubmittedLaunchPromptWhenReady({
    tabId: workerTab.tabId,
    ptyId: workerTerminal.ptyId,
    agent: workerAgent,
    content: workerPrompt
  }).catch((error: unknown) => {
    console.warn('Mentored launch: Worker prompt delivery failed', error)
    reportAgentPromptDeliveryFailure(workerAgent)
  })
}
