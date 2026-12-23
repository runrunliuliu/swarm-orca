/**
 * The new-workspace composer's launch mode: today's single agent, a Swarm
 * Coordinator that dispatches Workers itself, a Peer trial launched on the
 * execution host (`orchestration.peer.v1`), or a Mentored Worker+Mentor pair.
 *
 * Peer mode does not build a prompt and does not create an Orca worktree: the
 * Runner provisions its own worktrees from the pinned plan, so this module only
 * has to keep it out of the coordinator/single prompt paths.
 *
 * This module owns the only two things that mode changes — the first prompt and
 * whether it is submitted — plus the `max_workers` field's parse rule. It
 * deliberately carries no model list, profile file, host or runtime id: the
 * Coordinator's own policy is asked for in conversation, never encoded here.
 * The one exception is the user's own launch terms, which are free text the user
 * writes in Settings; the repository supplies no budget, writable root or merge
 * permission as a default.
 */
import type { TuiAgent } from '../../../shared/tui-agent'

export type NewWorkspaceLaunchMode = 'single' | 'swarm' | 'peer' | 'mentored'

/** Pane arrangement for a Mentored launch: side-by-side split (default) or two tabs. */
export type MentoredLaunchLayout = 'split' | 'tabs'

/** What the composer collects for a Mentored launch besides the Worker agent. */
export type MentoredLaunchSelection = {
  mentorAgent: TuiAgent | null
  layout: MentoredLaunchLayout
  /** One-shot model override from the Mentor's quota-routing recommendation. */
  mentorModel?: string | null
}

/**
 * What the composer's launch-mode section hands to submit. `maxWorkers` is the
 * parsed field, so a blank or invalid entry arrives as null and the swarm branch
 * is skipped rather than guessed at. `mentored` is present only in mentored mode.
 */
export type NewWorkspaceLaunchSelection = {
  mode: NewWorkspaceLaunchMode
  maxWorkers: number | null
  mentored?: MentoredLaunchSelection
}

/** Form default, not a repository policy: the user still sees and can edit it. */
export const DEFAULT_SWARM_MAX_WORKERS = 4

/** Upper bound on the form field; a larger cap is a typo, not a real Run budget. */
export const MAX_SWARM_MAX_WORKERS = 1000

/**
 * Parse the `max_workers` field. Only a positive integer is a usable cap on one
 * Run's concurrency: blank, zero, negative, decimal, over-limit and non-numeric
 * input all return null, so the composer disables submit instead of sending a
 * value the Coordinator would have to reinterpret.
 */
export function parseSwarmMaxWorkers(value: string): number | null {
  const trimmed = value.trim()
  if (!/^[0-9]+$/.test(trimmed)) {
    return null
  }
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_SWARM_MAX_WORKERS
    ? parsed
    : null
}

/**
 * Whether the start mode keeps the primary button disabled. A swarm start needs
 * a selected agent to run the Coordinator and a real cap; every other
 * combination leaves the existing create gates alone, so this can only ever
 * *add* a reason to block.
 */
export function launchModeBlocksCreate(
  launchMode: NewWorkspaceLaunchMode,
  rawMaxWorkers: string,
  agentSelected: boolean,
  mentorSelected = false
): boolean {
  if (launchMode === 'peer') {
    // Peer mode has its own gate (resolved plan + capabilities). Reusing the
    // coordinator's agent/max_workers rule here would hide a Peer trial behind a
    // field it never sends.
    return true
  }
  if (launchMode === 'mentored') {
    // A Mentored start needs both roles: the Worker writes, the Mentor reviews.
    // Either missing means there is no pair to launch, so block rather than
    // silently degrading to a single agent.
    return !agentSelected || !mentorSelected
  }
  return launchMode === 'swarm' && (!agentSelected || parseSwarmMaxWorkers(rawMaxWorkers) === null)
}

/**
 * The single repository-relative path the template cites. Renaming the skill
 * must update this constant — the template intentionally does not copy the
 * skill's contents, so there is nothing else to keep in sync.
 */
export const SWARM_COORDINATOR_SKILL_PATH = 'swarm/skills/swarm-orchestration/SKILL.md'

export type SwarmLaunchPromptArgs = {
  /** The linked work item's URL. Absent when the user linked nothing. */
  issueUrl?: string | null
  /** Absolute path of the workspace's repository, from the composer's own selection. */
  repoPath?: string | null
  /** Branch the worktree starts from; absent means the project default. */
  baseRef?: string | null
  maxWorkers: number
  /**
   * User-level authorization terms (Settings -> Orchestration), already serialized to text.
   * Since the structured form exists this is produced by `resolveSwarmLaunchAuthorizationTerms`,
   * so a caller must not strip or re-wrap it. Empty or absent keeps the template's own ask-first
   * wording, so the default brief is unchanged.
   */
  authorizationTerms?: string | null
  /** Free-form note; appended after the template, never instead of it. */
  note?: string
}

/**
 * Trim the authorization-terms setting into the text the brief may carry.
 *
 * Only a string is usable: an older profile or a hand-edited value must fall back to the
 * template's ask-first wording instead of inventing an authorization. An empty result means
 * "not given", which is why the default output stays byte-identical to the pre-terms template.
 */
export function resolveSwarmLaunchAuthorizationTerms(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Build the first prompt for a Swarm Coordinator launch.
 *
 * Two properties are load-bearing, both from the M1 design:
 * - the URL is an *intent*, not a task source: `swarm/start_grant.py` wants an
 *   absolute path plus a SHA, so the Coordinator must
 *   write the issue body and this authorization to a file first and report it;
 * - `max_workers` counts every agent the Run uses (review, integration, nested,
 *   discussion), so the prompt says so — otherwise the number is read as
 *   "workers that write code" and gets bypassed.
 */
export function buildSwarmLaunchPrompt(args: SwarmLaunchPromptArgs): string {
  const target = args.issueUrl?.trim()
    ? `目标：${args.issueUrl.trim()}`
    : '目标：见下（未提供链接，开工前先问我目标，不要猜）'
  const location = args.repoPath?.trim()
    ? `；仓库 ${args.repoPath.trim()}${args.baseRef?.trim() ? `，基线 ${args.baseRef.trim()}` : ''}。`
    : '。'
  const lines = [
    `以 Swarm Coordinator 模式开始工作；先完整读取 ${SWARM_COORDINATOR_SKILL_PATH} 再动手。`,
    `${target}${location}`,
    `max_workers=${args.maxWorkers}；含审查、集成、嵌套与讨论用 agent，不另开 Run 绕过该上限。`,
    '开工前先把任务源落盘为一个文件（issue 正文 + 本次授权），把路径与 SHA 报给我，并以它作为任务源。'
  ]
  // Why the ask-first line is replaced, not kept: with terms the brief would otherwise say both
  // "ask me about budget/roots/merge" and "do not ask again". Without terms the line is unchanged,
  // so the pre-terms output stays byte-identical.
  const authorizationTerms = resolveSwarmLaunchAuthorizationTerms(args.authorizationTerms)
  if (authorizationTerms) {
    lines.push(
      `本次已给定：${authorizationTerms}`,
      '以上各项视为我已确认，不要再为它们反问。',
      '未覆盖的授权项（缺预算、缺可写根、合并、部署、写根外写、超预算）按不授权处理：跳过并记为 blocked，继续做能做的部分。'
    )
  } else {
    lines.push('缺预算、可写根、是否允许合并或部署时先问我，不要用默认值。')
  }
  const note = args.note?.trim()
  if (note) {
    lines.push('', note)
  }
  return lines.join('\n')
}

/** Everything the quick-create path needs to know about the first prompt. */
export type QuickCreateLaunchPromptPlan = {
  /** Text that may travel on the launch command, i.e. an argv/flag prompt. */
  commandPrompt: string
  /** Draft text for the argv-prefill launch plan; null when the prompt is not a draft. */
  draftPrompt: string | null
  /** Prompt the agent starts clean with and the renderer pastes once it is ready. */
  pasteAfterReadyPrompt: string | null
  /** Whatever the agent ends up receiving — what a structured route delivers. */
  deliveredPrompt: string
  promptDelivery: 'draft' | 'auto-submit' | 'submit-after-ready'
}

/**
 * Decide the first prompt and its delivery for a quick create.
 *
 * The single-agent branch returns its inputs untouched: same text, same
 * `draft`/`auto-submit` decision as before the launch mode existed. The swarm
 * branch is only taken when the user asked for it *and* the cap parsed, so an
 * invalid field can never quietly start a Coordinator with a guessed value.
 */
export function planQuickCreateLaunchPrompt(args: {
  selection: NewWorkspaceLaunchSelection
  agentSelected: boolean
  singleAgentPrompt: string
  singleAgentDraftPrompt: string | null
  linkedWorkItemUrl: string | null
  repoPath: string
  baseRef: string | null
  authorizationTerms?: string | null
  note: string
}): QuickCreateLaunchPromptPlan {
  const { selection } = args
  if (selection.mode === 'mentored' && args.agentSelected && selection.mentored?.mentorAgent) {
    // Why empty prompts: the Run id and each pane's terminal handle only exist
    // after the worktree and both terminals are up, so the role prompts are
    // composed and delivered by the post-create mentored launch, not here. The
    // agent still launches clean (no argv/draft prompt) and the request carries
    // `submit-after-ready` so nothing is submitted on its behalf early.
    return {
      commandPrompt: '',
      draftPrompt: null,
      pasteAfterReadyPrompt: null,
      deliveredPrompt: '',
      promptDelivery: 'submit-after-ready'
    }
  }
  const swarmPrompt =
    selection.mode === 'swarm' && args.agentSelected && selection.maxWorkers !== null
      ? buildSwarmLaunchPrompt({
          issueUrl: args.linkedWorkItemUrl,
          repoPath: args.repoPath,
          baseRef: args.baseRef,
          maxWorkers: selection.maxWorkers,
          authorizationTerms: args.authorizationTerms,
          note: args.note
        })
      : null
  if (swarmPrompt) {
    return {
      commandPrompt: '',
      draftPrompt: null,
      pasteAfterReadyPrompt: swarmPrompt,
      deliveredPrompt: swarmPrompt,
      promptDelivery: 'submit-after-ready'
    }
  }
  return {
    commandPrompt: args.singleAgentPrompt,
    draftPrompt: args.singleAgentDraftPrompt,
    pasteAfterReadyPrompt: null,
    deliveredPrompt: args.singleAgentDraftPrompt ?? args.singleAgentPrompt,
    promptDelivery: args.singleAgentDraftPrompt ? 'draft' : 'auto-submit'
  }
}
