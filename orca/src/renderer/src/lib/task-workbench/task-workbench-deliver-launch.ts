import { activateTabAndFocusPane } from '@/lib/activate-tab-and-focus-pane'
import { getAgentLabel } from '@/lib/agent-catalog'
import { getAgentSessionOptionCatalog } from '../../../../shared/agent-session-option-catalog'
import { copyPromptToastAction } from '@/lib/copy-prompt-toast-action'
import { launchAgentInNewTab } from '@/lib/launch-agent-in-new-tab'
import type { AgentPromptSubmissionVerdict } from '@/lib/agent-prompt-submission'
import { activateAndRevealWorktree } from '@/lib/worktree-activation'
import { toast } from 'sonner'
import { useAppStore } from '@/store'
import type { TuiAgent } from '../../../../shared/tui-agent'
import {
  describeAgentPromptDeliveryFailure,
  type AgentPromptDeliveryFailureReason
} from '@/lib/launch-agent-paste-timeout-notice'
import {
  TASK_WORKBENCH_DELIVER_SESSION_LABEL,
  isTaskWorkbenchDeliverSessionName
} from '@/components/task-workbench/task-workbench-deliver-session'
import {
  describeTaskWorkbenchDeliverAgents,
  resolveTaskWorkbenchDeliverAgent
} from './task-workbench-deliver-model-field'
import {
  buildTaskWorkbenchDeliverInstruction,
  type TaskWorkbenchDeliverInput,
  type TaskWorkbenchDeliverIntegrationMode,
  type TaskWorkbenchDeliverSource
} from './task-workbench-deliver-instruction'

export {
  buildTaskWorkbenchDeliverInstruction,
  type TaskWorkbenchDeliverInput,
  type TaskWorkbenchDeliverIntegrationMode,
  type TaskWorkbenchDeliverSource
}

// Re-exported so the fact-row host keeps its single sanctioned edge into this
// module (task-workbench-import-boundary.test.ts) while the sidebar reads the
// same description from the light module directly.
export {
  describeTaskWorkbenchDeliverAgentField,
  describeTaskWorkbenchDeliverModel,
  enrichTaskWorkbenchDeliverAgentField,
  type TaskWorkbenchDeliverAgentField,
  type TaskWorkbenchDeliverModelField
} from './task-workbench-deliver-model-field'

/**
 * The one launch path behind both delivery entries (README §7.11.3 rule 1).
 *
 * Why it exists at all: §7.9 says the workbench does not start agents; §7.11.4
 * is its bounded exception — no agent choice, no branch, no new worktree, one
 * tab in an existing workspace. This module keeps that boundary in one place:
 * it reuses `resolveDefaultAgentForNewTab` + `launchAgentInNewTab` exactly as
 * `start-agent-in-repo-checkout.ts` does, and adds nothing to the wire or disk.
 *
 * Why the session identity is `quickCommandLabel`: task source D2 chose the
 * existing tab field, so "a delivery session exists" is readable from the
 * workbench's own agent rows (`DashboardCard.conversationName`) with no new
 * field, no new persistence and no new RPC.
 */

export type TaskWorkbenchDeliverLaunchResult =
  | {
      ok: true
      tabId: string
      /**
       * How far this delivery actually got (issue #60).
       *
       * Why it is part of the result and not a toast inside the launcher: creating the tab, writing
       * the instruction, and the agent turning it into a turn are three different facts, and the
       * delivery entry is the only place that may state them. The promise never rejects; it is
       * already reported by {@link reportTaskWorkbenchDeliverSettlement}, so a host that ignores it
       * still gets the existing behaviour plus one honest notice when the write was not confirmed.
       */
      settlement: Promise<TaskWorkbenchDeliverSettlement>
    }
  | {
      ok: false
      /** `agent-unavailable` (issue #250): the confirmation's pick is no
       *  longer detected-and-enabled on the executing host, so the host must
       *  ask the reader to choose again rather than launch a different agent. */
      reason: 'no-agent' | 'already-delivering' | 'agent-unavailable'
    }

/**
 * What one delivery launch can say about its own instruction.
 *
 * Reading order: the launch result (`ok`) says the session started; `written` says the instruction
 * reached the agent's input; only `submitted` claims a turn began, and it is emitted solely from
 * the agent's own status moving into `working` after the write (issue #60).
 */
export type TaskWorkbenchDeliverSettlement =
  | { state: 'submitted' }
  | { state: 'written' }
  | { state: 'unconfirmed'; reason: { reason: 'observed-no-turn' } }
  | {
      state: 'not-delivered'
      reason: AgentPromptDeliveryFailureReason
      alreadyNotified: boolean
    }
  | { state: 'unreported'; reason: { reason: 'route-unreported' } }

/**
 * The frozen no-agent notice (§7.11.3 rule 6: reuse the existing terminal line,
 * never invent a new one). Exported so both delivery hosts — the task-page fact
 * row and the sidebar confirmation — render one pair instead of two copies that
 * can drift (F6).
 */
export const TASK_WORKBENCH_DELIVER_NO_AGENT_NOTICE = {
  key: 'auto.components.Terminal.5b2c1a9e44',
  fallback: 'No agent CLI detected — install one or pick a default agent in Settings.'
} as const

/**
 * Host-published launches in flight (§7.12 A5).
 *
 * Why a time window and not a stored fact: the host route writes its marker
 * asynchronously (the host RPC has to answer and the mirror has to arrive), so
 * for a short while the store legitimately has no marker tab. Without this
 * guard a second click in that window starts a second agent — the exact failure
 * §7.11.6 bound 2 described. Local and structured routes publish their tab
 * synchronously, so they clear the entry immediately; the window only covers the
 * host RPC's own 15s deadline plus the mirror.
 */
const HOST_LAUNCH_IN_FLIGHT_MS = 20_000
const inFlightHostLaunches = new Map<string, number>()

function isHostLaunchInFlight(worktreeId: string): boolean {
  const startedAt = inFlightHostLaunches.get(worktreeId)
  if (startedAt === undefined) {
    return false
  }
  if (Date.now() - startedAt > HOST_LAUNCH_IN_FLIGHT_MS) {
    inFlightHostLaunches.delete(worktreeId)
    return false
  }
  return true
}

/** Test-only reset: the window is module state. */
export function resetTaskWorkbenchDeliverInFlight(): void {
  inFlightHostLaunches.clear()
}

/** The marker test the launcher and the state projection must agree on: the
 *  tab field the launcher writes, read back from the live tab model. */
function isDeliverMarkerTab(tab: { quickCommandLabel?: string | null }): boolean {
  return isTaskWorkbenchDeliverSessionName(tab.quickCommandLabel)
}

/**
 * The existing delivery session's tab id in this workspace, or null.
 *
 * Why the unified tabs first: `createTab` publishes the unified tab atomically
 * with the runtime row, so this is the index that is already up to date when a
 * second click lands in the same tick. Terminal rows are the legacy fallback
 * for a partial store shape.
 */
export function findTaskWorkbenchDeliverTabId(worktreeId: string): string | null {
  const state = useAppStore.getState()
  const unified = (state.unifiedTabsByWorktree?.[worktreeId] ?? []).find(isDeliverMarkerTab)
  if (unified) {
    return unified.id
  }
  const rows = (state.tabsByWorktree?.[worktreeId] ?? []).find(isDeliverMarkerTab)
  return rows?.id ?? null
}

/** Reveal the existing delivery session (the `[ 打开终端 ]` action). */
export function revealTaskWorkbenchDeliverTab(worktreeId: string): boolean {
  const tabId = findTaskWorkbenchDeliverTabId(worktreeId)
  if (tabId === null) {
    return false
  }
  // Why activate first: the tab lives in this workspace's tab list, and the
  // entry can be clicked from a row that is not the active workspace.
  if (activateAndRevealWorktree(worktreeId) === false) {
    return false
  }
  activateTabAndFocusPane(tabId, null)
  return true
}

/**
 * Start the delivery agent in the workspace being delivered.
 *
 * The synchronous store re-check is the second half of the idempotency guard
 * (the projection turning a marker row into `[ 打开终端 ]` is the first): a
 * double click cannot launch twice because the first launch's `createTab` has
 * already published the marker tab by the time this function returns.
 */
export function launchTaskWorkbenchDeliver(
  input: TaskWorkbenchDeliverInput
): TaskWorkbenchDeliverLaunchResult {
  if (
    findTaskWorkbenchDeliverTabId(input.worktreeId) !== null ||
    isHostLaunchInFlight(input.worktreeId)
  ) {
    return { ok: false, reason: 'already-delivering' }
  }
  const state = useAppStore.getState()
  // Issue #250: an explicit pick from the confirmation must still be a
  // detected-and-enabled agent on the executing host — detections and the
  // disabled list can change while the popover is open. Anything else is
  // refused so the host can offer re-selection instead of launching a
  // different agent than the reader chose.
  let agent: TuiAgent | null
  if (input.agent !== undefined) {
    const { agents } = describeTaskWorkbenchDeliverAgents(input.worktreeId)
    agent = agents.includes(input.agent) ? input.agent : null
    if (!agent) {
      return { ok: false, reason: 'agent-unavailable' }
    }
  } else {
    agent = resolveTaskWorkbenchDeliverAgent(input.worktreeId)
    if (!agent) {
      return { ok: false, reason: 'no-agent' }
    }
  }
  // Why activate first: same reason as the repo-checkout entry — the new tab is
  // created in this worktree's tab list, which may not be the active workspace.
  activateAndRevealWorktree(input.worktreeId)
  const instruction = buildTaskWorkbenchDeliverInstruction(input)
  // The model override is per-agent and catalog-gated (issue #244): an agent
  // without a launch-time model flag never sees the confirmation's field, so
  // `input.model` is only honored — and only persisted — when the catalog can
  // actually apply it. `input.model === undefined` means the field was not
  // offered, so the persisted per-agent default still applies; a submitted
  // string ('' included) is the reader's authoritative choice.
  const supportsModel = getAgentSessionOptionCatalog(agent)?.modelApply.launchArgs !== undefined
  // The field was described for `input.modelAgent`; the agent resolved here can
  // differ because detections or settings changed while the popover was open.
  // A model id from another agent's namespace must not be launched or persisted
  // (issue #244), so it is dropped and the real agent's default applies.
  const modelApplies = input.modelAgent === undefined || input.modelAgent === agent
  const submittedModel = modelApplies ? input.model?.trim() : undefined
  const model = supportsModel
    ? input.model === undefined || !modelApplies
      ? state.settings?.deliveryModels?.[agent]?.trim() || undefined
      : submittedModel || undefined
    : undefined
  let submitVerdict: AgentPromptSubmissionVerdict | null = null
  const launched = launchAgentInNewTab({
    agent,
    ...(model ? { model } : {}),
    worktreeId: input.worktreeId,
    prompt: instruction,
    promptDelivery: 'submit-after-ready',
    quickCommandLabel: TASK_WORKBENCH_DELIVER_SESSION_LABEL,
    launchSource: input.source,
    onPromptSubmitVerdict: (verdict) => {
      submitVerdict = verdict
    }
  })
  if (!launched) {
    // No startup plan means no session was started; the entry shows the same
    // existing no-agent copy, so the two collapse into one reported reason.
    return { ok: false, reason: 'no-agent' }
  }
  if (supportsModel && input.model !== undefined && modelApplies) {
    // The submitted value becomes this agent's next Deliver default (issue
    // #244); '' clears it. Persisted only once a session actually launched —
    // a refused or failed launch must not rewrite the default.
    const next = { ...state.settings?.deliveryModels }
    if (model) {
      next[agent] = model
    } else {
      delete next[agent]
    }
    void state.updateSettings?.({ deliveryModels: next })
  }
  // Local and structured routes published their marker synchronously; only the
  // host route needs the window (see the comment above).
  if (launched.surface.kind === 'host-published') {
    inFlightHostLaunches.set(input.worktreeId, Date.now())
  }
  const settlement = settleTaskWorkbenchDeliverSettlement({
    ...(launched.promptDeliveryResult ? { promptDeliveryResult: launched.promptDeliveryResult } : {}),
    readVerdict: () => submitVerdict
  }).then((settled) => {
    try {
      reportTaskWorkbenchDeliverSettlement({ settlement: settled, agent, prompt: instruction })
    } catch {
      // The settlement is the result; a failed toast must not turn it into a rejection.
    }
    return settled
  })
  // A paired host owns the tab; this client has no local id to reveal.
  return {
    ok: true,
    tabId: launched.surface.kind === 'host-published' ? '' : launched.surface.tabId,
    settlement
  }
}

/**
 * Turn a launch's delivery report into the one statement it is allowed to make.
 *
 * Why a separate function: both the local terminal route and the host-published route answer with
 * a boolean (`delivered`) that only ever meant "the paste was issued". The verdict says what the
 * agent published about the turn, and `idle`-before/`idle`-after is the case issue #60 was silent
 * about: the instruction sat in the input box while a turn that had already started kept running.
 */
export async function settleTaskWorkbenchDeliverSettlement(args: {
  promptDeliveryResult?: Promise<{
    delivered: boolean
    failureNotified: boolean
    failureReason?: AgentPromptDeliveryFailureReason
    routeUnreported?: boolean
  }>
  readVerdict: () => AgentPromptSubmissionVerdict | null
}): Promise<TaskWorkbenchDeliverSettlement> {
  if (!args.promptDeliveryResult) {
    // Why not a failure: this route reports nothing about the prompt, so delivery cannot claim it
    // either way. Saying "failed" here would invent evidence (the same rule the projection follows).
    return { state: 'unreported', reason: { reason: 'route-unreported' } }
  }
  let delivered: boolean
  let failureNotified: boolean
  let failureReason: AgentPromptDeliveryFailureReason | undefined
  let routeUnreported: boolean
  try {
    const result = await args.promptDeliveryResult
    delivered = result.delivered
    failureNotified = result.failureNotified
    failureReason = result.failureReason
    routeUnreported = result.routeUnreported === true
  } catch {
    return { state: 'unreported', reason: { reason: 'route-unreported' } }
  }
  if (!delivered) {
    const reason: AgentPromptDeliveryFailureReason = routeUnreported
      ? { reason: 'route-unreported', ...(failureReason ? { cause: failureReason } : {}) }
      : (failureReason ?? { reason: 'route-unreported' })
    return { state: 'not-delivered', reason, alreadyNotified: failureNotified }
  }
  switch (args.readVerdict()) {
    case 'submitted':
      return { state: 'submitted' }
    case 'unconfirmed':
      return { state: 'unconfirmed', reason: { reason: 'observed-no-turn' } }
    case 'not-written':
      // The route wrote and then lost its own write; treat it as the failed-delivery case.
      return {
        state: 'not-delivered',
        reason: { reason: 'route-unreported' },
        alreadyNotified: failureNotified
      }
    case 'written':
    case null:
      return { state: 'written' }
  }
}

/**
 * Surface a delivery that could not be confirmed, and stay silent otherwise.
 *
 * Both delivery hosts use the same reason-specific copy. A success sentence would be new interface
 * copy for a state the reader can already see in the new session.
 */
export function reportTaskWorkbenchDeliverSettlement(args: {
  settlement: TaskWorkbenchDeliverSettlement
  agent: TuiAgent
  prompt: string
}): void {
  const agentLabel = getAgentLabel(args.agent)
  if (args.settlement.state === 'unconfirmed') {
    toast.warning(
      describeAgentPromptDeliveryFailure(args.settlement.reason, agentLabel),
      copyPromptToastAction(args.prompt)
    )
    return
  }
  if (args.settlement.state === 'not-delivered' && !args.settlement.alreadyNotified) {
    // Why suppressed when already notified: the terminal route's own readiness notice has spoken,
    // and two toasts for one failed paste read as two failures (F6: one sentence, one surface).
    toast.error(
      describeAgentPromptDeliveryFailure(args.settlement.reason, agentLabel),
      copyPromptToastAction(args.prompt)
    )
    return
  }
  if (args.settlement.state === 'unreported') {
    toast.error(
      describeAgentPromptDeliveryFailure(args.settlement.reason, agentLabel),
      copyPromptToastAction(args.prompt)
    )
  }
}
