import { useAppStore } from '@/store'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import type { RuntimeClientTarget } from '@/runtime/runtime-rpc-client'
import { getRuntimeEnvironmentIdForWorktree } from '@/lib/worktree-runtime-owner'
import { toHostSessionTabId, toWebTerminalSurfaceTabId } from '@/runtime/web-terminal-surface-id'
import type { WorktreeCreationRequest } from '@/lib/pending-worktree-creation'
import type { MentoredPairRetryContext } from '@/lib/mentor-pair-state'
import type { SavedMentoredPair } from './mentor-pair-persistence'
import type {
  RuntimeTerminalListResult,
  RuntimeTerminalSummary
} from '../../../shared/runtime-terminal-contracts'
import type { TuiAgent } from '../../../shared/tui-agent'

const TERMINAL_POLL_INTERVAL_MS = 500
export const WORKER_TERMINAL_WAIT_MS = 60_000
export const MENTOR_TERMINAL_WAIT_MS = 30_000
const RUN_CREATE_TIMEOUT_MS = 15_000
export const MENTORED_RUN_OBJECTIVE_PREFIX = 'Mentored pair: '

type AppStoreSnapshot = ReturnType<typeof useAppStore.getState>

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function runtimeTargetForWorktree(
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

export function mentoredTerminalIdentity(
  terminal: RuntimeTerminalSummary,
  ptyId: string
): SavedMentoredPair['worker'] {
  return {
    handle: terminal.handle,
    ptyId,
    incarnationId: terminal.incarnationId ?? null,
    executionHostId: terminal.executionHostId ?? null
  }
}

/** The renderer tab the Worker agent runs in, mirroring the seed resolver's order. */
export function resolveWorkerTab(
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
    backendTabId ?? stamped?.id ?? args.primaryTabId ?? args.startupTerminalTabId ?? null
  return {
    tabId: rendererTabId,
    hostTabId: rendererTabId ? toHostSessionTabId(rendererTabId) : null
  }
}

export async function waitForTerminal(args: {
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

export function retryContextFrom(
  request: WorktreeCreationRequest,
  args: {
    primaryTabId: string | null
    startupTerminalTabId?: string
    backendSpawned: boolean
  }
): MentoredPairRetryContext {
  const context = promptContext(request)
  return {
    objective: MENTORED_RUN_OBJECTIVE_PREFIX + request.name,
    workerAgent: request.agent as TuiAgent,
    primaryTabId: args.primaryTabId,
    ...(args.startupTerminalTabId !== undefined
      ? { startupTerminalTabId: args.startupTerminalTabId }
      : {}),
    backendSpawned: args.backendSpawned,
    issueUrl: context.issueUrl,
    repoPath: context.repoPath,
    baseRef: context.baseRef,
    note: context.note
  }
}

export async function createMentoredRun(
  target: RuntimeClientTarget,
  objective: string,
  workerHandle: string
): Promise<string | null> {
  try {
    const created = await callRuntimeRpc<{ run?: { id?: string } }>(
      target,
      'orchestration.runCreate',
      { objective, from: workerHandle },
      { timeoutMs: RUN_CREATE_TIMEOUT_MS }
    )
    return created.run?.id ?? null
  } catch (error) {
    console.warn('Mentored launch: orchestration.runCreate failed', error)
    return null
  }
}
