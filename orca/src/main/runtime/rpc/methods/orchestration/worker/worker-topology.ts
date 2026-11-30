import type { AgentLaunchPreferences } from '../../../../../../shared/agent-session-host-authority'
import { narrowStructuredLaunchSeedOptions } from '../../../../../../shared/native-chat-session-option-defaults'
import type { TuiAgent } from '../../../../../../shared/tui-agent'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import type { OrchestrationDb } from '../../../../orchestration/db'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { createStructuredWorkerSession } from '../../orchestration-structured-worker-session'
import type { TerminalCreateOptions } from '../../../../runtime-terminal-contracts'
import {
  describeTerminalRevealRecovery,
  TERMINAL_REVEAL_REASON_CODE_PREFIX,
  type TerminalRevealFailureReason
} from '../../../../orca-runtime-terminal-reveal-recovery'

// Why the shared prefix: createTerminalRevealWarning writes it, so deriving the reader from it
// keeps the two from drifting apart silently.
const REVEAL_REASON_CODE_PATTERN = new RegExp(
  `${TERMINAL_REVEAL_REASON_CODE_PREFIX}\\s*([a-z_]+)`,
  'g'
)

/**
 * The reason code a reveal warning declares, or `null` when it declares none.
 *
 * Why the **last** match: the warning quotes the renderer's own `error.message` (`Reason: ...`)
 * before it states the code, so that message is attacker-adjacent text sitting in the same string.
 * A first-match reader could be steered by a renderer that echoes `Reason code: no_renderer`; the
 * writer always appends the real code after the quoted detail, so the last match is the true one.
 */
export function readTerminalRevealReasonCode(
  text: string | undefined
): TerminalRevealFailureReason | null {
  const matches = text ? [...text.matchAll(REVEAL_REASON_CODE_PATTERN)] : []
  const code = matches.at(-1)?.[1]
  switch (code) {
    // Why the explicit arm: a create that carried no warning at all (or a warning with no code)
    // hands this reader `undefined`. That is a third input class, not a missing case, and the
    // default arm must keep meaning "some code this build does not know", never "no input".
    case undefined:
      return null
    case 'no_renderer':
    case 'renderer_unavailable':
    case 'renderer_timeout':
    case 'renderer_rejected':
      return code
    default:
      return null
  }
}

/**
 * The machine-readable half of a create receipt's reveal warning.
 *
 * Why it exists: `warning` is prose, and prose cannot be acted on by a list or release projection.
 * A settled Dispatch whose Worker terminal no renderer ever adopted has no UI close path, so the
 * lawful stop has to be nameable from the record itself — without anyone parsing a sentence, and
 * without the reader inferring `user_takeover` from `surface: 'background'`.
 */
export type WorkerTerminalDiscovery = {
  /** False when no renderer adopted the terminal; absent means the tab was adopted normally. */
  discoverable: boolean
  /** Mirrors the runtime warning's reason code, when the runtime supplied one. */
  reason?: string
  /** Renderer-independent stop: a terminal-only close, never a substitute for `worker-release`. */
  closeCommand?: string
  /** Renderer-dependent adopt-into-tab action, only when a renderer can still take the tab. */
  focusCommand?: string
}

export function describeWorkerTerminalDiscovery(
  handle: string,
  warning: string | undefined
): WorkerTerminalDiscovery | undefined {
  const reason = readTerminalRevealReasonCode(warning)
  // Why three states and not "any warning is a failed reveal": `warning` is an open string on the
  // create contract, so "carries a warning" is not the same fact as "no renderer adopted it".
  //   1. adopted       — no warning at all; no record, its absence is the signal.
  //   2. undiscoverable — a reason code (the structured fact), or, for rows written before codes
  //                       existed, the legacy reveal sentence. Only these may record the failure.
  //   3. unrelated warning — some other create warning. It says nothing about discoverability, and
  //                       recording `discoverable: false` for it would fence a healthy terminal's
  //                       release forever (issue #69).
  if (!reason && !isLegacyUndiscoverableWarning(warning)) {
    return undefined
  }
  const recovery = describeTerminalRevealRecovery(handle)
  // Why: `no_renderer` is the one code where the renderer-dependent advice is known to no-op, so
  // it is withheld; an older runtime that shipped no code keeps it, as its warning assumed it.
  const rendererRecoverable = reason !== 'no_renderer'
  return {
    discoverable: false,
    ...(reason ? { reason } : {}),
    closeCommand: recovery.commands.close,
    ...(rendererRecoverable ? { focusCommand: recovery.commands.focus } : {})
  }
}

/**
 * The sentence every pre-`Reason code:` reveal warning starts with.
 *
 * Legacy only: historical rows are frozen JSON, so their wording can never change, while a current
 * writer is expected to declare a code. Kept narrow on purpose — a loose "something went wrong"
 * test here would classify unrelated warnings as undiscoverable.
 */
const LEGACY_UNDISCOVERABLE_WARNING = /could not make it discoverable/i

function isLegacyUndiscoverableWarning(warning: string | undefined): boolean {
  return typeof warning === 'string' && LEGACY_UNDISCOVERABLE_WARNING.test(warning)
}

export type WorkerEffect = {
  kind: 'worktree' | 'terminal' | 'setup' | 'dispatch_input'
  action?: string
  role?: string
  id?: string
  state?: string
  tabId?: string
  leafId?: string
  requested?: string
  effective?: string
  source?: string
  hookFound?: boolean
  startupPolicy?: string
  terminalId?: string
  surface?: 'visible' | 'background'
  warning?: string
  /** Present only when the terminal was not adopted into a tab at creation. */
  discovery?: WorkerTerminalDiscovery
}

export type WorkerSetupReceipt = {
  requested: 'run' | 'skip' | 'inherit' | 'not_applicable'
  effective: 'run' | 'skip' | 'inherit' | 'not_applicable'
  source: string
  hookFound: boolean
  startupPolicy: 'start-immediately' | 'wait-for-setup'
  state:
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'skipped'
    | 'not_configured'
    | 'spawn_failed'
    | 'not_applicable'
}

export function requireWorkerAuthority(runtime: OrcaRuntimeService, terminalHandle: string) {
  const authority = runtime.getOrchestrationDispatchAuthority(terminalHandle)
  const paneKey = authority?.paneKey ?? runtime.getTerminalPaneKey(terminalHandle)
  const processIncarnation =
    authority?.processIncarnation ?? runtime.getTerminalProcessIncarnation(terminalHandle)
  if (!paneKey || !processIncarnation) {
    throw new Error('stable_pane_required')
  }
  return {
    paneKey,
    processIncarnation,
    ...(authority?.launchTokenHash ? { launchTokenHash: authority.launchTokenHash } : {}),
    ...(authority?.hostScope ? { hostScope: JSON.stringify(authority.hostScope) } : {})
  }
}

/**
 * The receipt fields this writer reads off a terminal create.
 *
 * Spelled structurally rather than as the runtime's full create receipt so a caller — a test, most
 * often — can supply exactly this half instead of asserting its way past the rest of the shape.
 */
export type WorkerTerminalCreate = {
  handle: string
  surface?: 'background' | 'visible'
  warning?: string
}

/** The one runtime capability worker terminal creation needs. */
export type WorkerTerminalCreator = {
  createTerminal: (
    selector: string,
    options: Parameters<OrcaRuntimeService['createTerminal']>[1]
  ) => Promise<WorkerTerminalCreate>
}

export async function createExistingWorktreeWorkerTerminal(args: {
  revalidateCoordinator?: () => void
  runtime: WorkerTerminalCreator
  worktreeId: string
  agent: TuiAgent
  startupPrompt?: string
  agentArgs?: string
  traeWorkspaceWrite?: TerminalCreateOptions['traeWorkspaceWrite']
  launchPreferences?: AgentLaunchPreferences
  taskId: string
  effects: WorkerEffect[]
}): Promise<{ handle: string; warning?: string; discovery?: WorkerTerminalDiscovery }> {
  args.revalidateCoordinator?.()
  const terminal = await args.runtime.createTerminal(`id:${args.worktreeId}`, {
    // Why: the agent id is not a shell command — `cursor` resolves to the Cursor
    // desktop app while its CLI is `cursor-agent`. Let the runtime build the
    // configured launcher instead of executing the raw id.
    startupAgent: args.agent,
    ...(args.agentArgs !== undefined ? { agentArgs: args.agentArgs } : {}),
    ...(args.traeWorkspaceWrite
      ? {
          traeWorkspaceWrite: args.traeWorkspaceWrite,
          requireFreshPane: true
        }
      : {}),
    ...(args.startupPrompt ? { startupPrompt: args.startupPrompt } : {}),
    launchSource: 'orchestration',
    ...(args.launchPreferences ? { launchPreferences: args.launchPreferences } : {}),
    title: `worker-${args.taskId}`,
    // Why: dispatching a worker is background work; it must not pull the sidebar
    // to the worker's workspace while the user is reading somewhere else.
    surfaceOwner: false
  })
  // Why: only the undiscoverable case gains a field, so an adopted terminal keeps the exact
  // receipt shape every existing reader already expects; its absence is the "adopted" signal.
  const discovery = describeWorkerTerminalDiscovery(terminal.handle, terminal.warning)
  args.effects.push({
    kind: 'terminal',
    role: 'agent',
    action: 'created',
    id: terminal.handle,
    surface: terminal.surface,
    warning: terminal.warning,
    ...(discovery ? { discovery } : {})
  })
  return {
    handle: terminal.handle,
    warning: terminal.warning,
    ...(discovery ? { discovery } : {})
  }
}

/**
 * A worker that IS a structured chat session, in the same shape the terminal path returns.
 *
 * `requireWorkerAuthority` needs no branch: the runtime's pane-key and process-incarnation getters
 * consult the structured registry, so the handle minted here answers exactly like a PTY handle.
 */
export async function createStructuredWorkerSessionForWorktree(args: {
  runtime: OrcaRuntimeService
  worktreeId: string
  agent: TuiAgent
  dispatchId: string
  /** `--model`/`--effort`; the session seeds them exactly as a saved selection is seeded. */
  launchPreferences?: AgentLaunchPreferences
  effects: WorkerEffect[]
}): Promise<Awaited<ReturnType<typeof createStructuredWorkerSession>>> {
  if (args.agent !== 'claude' && args.agent !== 'codex') {
    throw new OrchestrationError(
      'agent_unconfigured',
      `Structured workers support claude and codex; ${args.agent} has no structured session.`
    )
  }
  const options = narrowStructuredLaunchSeedOptions(args.launchPreferences)
  const created = await createStructuredWorkerSession({
    runtime: args.runtime,
    worktreeId: args.worktreeId,
    agent: args.agent,
    dispatchId: args.dispatchId,
    ...(options ? { options } : {}),
    onJournalActivity: (sessionId) =>
      args.runtime.notifyStructuredSessionJournalActivity?.(sessionId)
  })
  args.effects.push({
    kind: 'terminal',
    role: 'agent',
    action: 'created',
    id: created.identity.handle,
    surface: 'background'
  })
  return created
}

export function applyWaitForSetupOutcome(
  receipt: WorkerSetupReceipt,
  effects: WorkerEffect[],
  wait: { satisfied: boolean; status: string }
): void {
  if (receipt.startupPolicy !== 'wait-for-setup' || receipt.state !== 'running') {
    return
  }
  if (wait.satisfied) {
    receipt.state = 'succeeded'
  } else if (wait.status === 'exited') {
    receipt.state = 'failed'
  } else {
    return
  }
  const setupEffect = effects.find((effect) => effect.kind === 'setup')
  if (setupEffect) {
    setupEffect.state = receipt.state
  }
}

export function monitorWorkerSetup(args: {
  runtime: OrcaRuntimeService
  db: OrchestrationDb
  runId: string
  dispatchId: string
  setupReceipt: WorkerSetupReceipt
  effects: WorkerEffect[]
}): void {
  const setupTerminal = args.effects.find(
    (effect) => effect.kind === 'terminal' && effect.role === 'setup' && effect.id
  )
  if (
    !setupTerminal?.id ||
    args.setupReceipt.startupPolicy !== 'start-immediately' ||
    args.setupReceipt.state !== 'running'
  ) {
    return
  }
  // Why: setup is intentionally non-gating, but command completion remains durable evidence.
  void args.runtime
    .waitForSetupTerminalCompletion(setupTerminal.id)
    .then((completion) => {
      const setupState = completion.exitCode === 0 ? 'succeeded' : 'failed'
      const evidence = args.db.updateWorkerSetupEvidence({
        dispatchId: args.dispatchId,
        setupState,
        effects: args.effects.map((effect) =>
          effect.kind === 'setup' ? { ...effect, state: setupState } : effect
        )
      })
      if (!evidence.changed) {
        return
      }
      const message = args.db.insertMessage({
        runId: args.runId,
        from: `dispatch:${args.dispatchId}`,
        to: `run:${args.runId}`,
        subject: `Setup ${setupState} for worker ${args.dispatchId}`,
        type: 'status',
        priority: setupState === 'failed' ? 'high' : 'normal',
        payload: JSON.stringify({
          dispatchId: args.dispatchId,
          setupState,
          terminalHandle: setupTerminal.id
        })
      })
      args.runtime.notifyMessageArrived(message.to_handle, message.type)
    })
    .catch(() => undefined)
}

export function isUnknownWorkerStartOutcome(error: unknown, stage: string): boolean {
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : ''
  if (code === 'operation_unknown') {
    return true
  }
  if (stage !== 'worktree_create') {
    return false
  }
  const message = error instanceof Error ? error.message : String(error)
  return /connection|disconnect|timed?\s*out|runtime changed|outcome unknown/i.test(message)
}
