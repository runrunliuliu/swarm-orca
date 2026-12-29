import type { TuiAgent } from '../../../shared/tui-agent'
import type { MentoredLaunchLayout, MentoredLaunchSelection } from './swarm-launch-prompt'

/**
 * The one repository-relative path both role prompts cite. The prompts
 * deliberately reference the skill instead of copying it, so this constant is
 * the only place that knows where `mentor-mode` lives — same contract as
 * `SWARM_COORDINATOR_SKILL_PATH` in `swarm-launch-prompt.ts`.
 */
export const MENTOR_MODE_SKILL_PATH = 'swarm/skills/mentor-mode/SKILL.md'

/**
 * The checkpoint transport both role prompts must route through (issue #517):
 * `send` proves enqueue before `await` is allowed, `await` matches the peer's
 * verdict and ACKs the whole batch. Hand-assembled `orca orchestration
 * send`/`check` pairs are what let both panes wait on a refused send.
 */
export const MENTOR_MODE_CHECKPOINT_PATH = 'swarm/skills/mentor-mode/scripts/checkpoint.py'

export type MentoredLaunchPromptRole = 'worker' | 'mentor'

export type MentoredLaunchPromptArgs = {
  role: MentoredLaunchPromptRole
  /** The lightweight orchestration Run both panes share. */
  runId: string
  /** The other pane's orchestration terminal handle (`term_…`/`run:…`). */
  peerHandle: string
  /** The linked work item's URL. Absent when the user linked nothing. */
  issueUrl?: string | null
  /** Absolute path of the workspace's repository. */
  repoPath?: string | null
  /** Branch the worktree started from; absent means the project default. */
  baseRef?: string | null
  /** Free-form note; appended after the template, never instead of it. */
  note?: string | null
}

function targetLine(issueUrl: string | null | undefined): string {
  const target = issueUrl?.trim()
  return target ? `目标：${target}` : '目标：见下（未提供链接，开工前先问我目标，不要猜）'
}

function locationLine(args: { repoPath?: string | null; baseRef?: string | null }): string {
  const repoPath = args.repoPath?.trim()
  const baseRef = args.baseRef?.trim()
  if (!repoPath) {
    return '。'
  }
  return `；仓库 ${repoPath}${baseRef ? `，基线 ${baseRef}` : ''}。`
}

/**
 * Build the first prompt for one pane of a Mentored launch.
 *
 * Both prompts stay public-safe: they name the skill path, the Run id, the
 * peer's terminal handle and the user's own task context — never a private
 * host, model profile or credential. The role split mirrors
 * `swarm/skills/mentor-mode/SKILL.md`: the Worker is the single writer, the
 * Mentor is read-only and its verdicts (`go|revise|stop|escalate`) carry no
 * delivery authority.
 */
export function buildMentoredLaunchPrompt(args: MentoredLaunchPromptArgs): string {
  const isWorker = args.role === 'worker'
  const peerRole = isWorker ? 'Mentor' : 'Worker'
  const lines = [
    isWorker
      ? `以 Mentored 模式开始：你是 Worker（唯一写入者），${peerRole} 只读审查。先完整读取 ${MENTOR_MODE_SKILL_PATH} 再动手。`
      : `以 Mentored 模式开始：你是 Mentor（只读审查者，不写代码、不代交付）。先完整读取 ${MENTOR_MODE_SKILL_PATH} 再动手。`,
    `Run：${args.runId.trim()}；对端（${peerRole}）句柄：${args.peerHandle.trim()}。`,
    `${targetLine(args.issueUrl)}${locationLine(args)}`
  ]
  if (!isWorker) {
    lines.push(
      'Worker 在 plan-gate / milestone / stuck-scope / pre-delivery 检查点通过 orchestration 邮箱找你；你的裁决只有 go|revise|stop|escalate。',
      `检查点收发只走 ${MENTOR_MODE_CHECKPOINT_PATH}（send 确认 queued 才允许 await；不要手拼 orca orchestration send/check，不要把配对 Run 当 --run）。`
    )
  } else {
    lines.push(
      '边界：可写根为当前 linked worktree（不修改主仓）；按 mentor-mode 协议执行（每检查点最多 2 轮止损），完成到 pre-delivery 检查点通过为止。未另行授权前默认不提交、不合并、不部署，不要为此反问，直接进入 plan-gate。',
      `检查点收发只走 ${MENTOR_MODE_CHECKPOINT_PATH}（send 确认 queued 才允许 await；不要手拼 orca orchestration send/check，不要把配对 Run 当 --run）。`
    )
  }
  const note = args.note?.trim()
  if (note) {
    lines.push('', note)
  }
  return lines.join('\n')
}

/**
 * Continuation prompt when a Mentor is re-enabled on an existing workspace
 * (issue #552): the Worker is already in flight, so the new read-only Mentor
 * joins a fresh lightweight Run and reviews from the current worktree state.
 * The original launch note is deliberately absent (issue #693): it was
 * one-shot guidance for the first Mentor and would mislead a re-enabled one.
 */
export function buildMentoredReenablePrompt(args: {
  runId: string
  peerHandle: string
  previousRunId?: string | null
  issueUrl?: string | null
  repoPath?: string | null
  baseRef?: string | null
}): string {
  const lines = [
    `以 Mentored 模式重新加入当前工作区：你是 Mentor（只读审查者，不写代码、不代交付）。先完整读取 ${MENTOR_MODE_SKILL_PATH} 再开始审查。`,
    `新 Run：${args.runId.trim()}；对端（Worker）句柄：${args.peerHandle.trim()}。${
      args.previousRunId?.trim() ? `（上一轮已释放 Run：${args.previousRunId.trim()}）` : ''
    }`,
    `${targetLine(args.issueUrl)}${locationLine(args)}`,
    '请先只读检查当前工作区现状（如 git status、git diff、最近提交），基于现状继续等待 Worker 的检查点请求并给出 go|revise|stop|escalate 裁决。',
    `检查点收发只走 ${MENTOR_MODE_CHECKPOINT_PATH}（send 确认 queued 才允许 await；不要手拼 orca orchestration send/check，不要把配对 Run 当 --run）。`
  ]
  return lines.join('\n')
}

/**
 * The Worker prompt for the degraded path (issue #389): the Mentor never came
 * up and the user chose single-agent continuation, so the Worker gets the same
 * task context without the two-role protocol it cannot complete. Public-safe
 * like the role prompts: task context only, no host or credential material.
 */
export function buildMentoredSingleAgentPrompt(args: {
  issueUrl?: string | null
  repoPath?: string | null
  baseRef?: string | null
  note?: string | null
}): string {
  const lines = [
    'Mentor 启动失败，本次以单 Agent 模式继续：你是唯一写入者，按原任务直接完成，不再等待辅导者检查点回复。',
    `${targetLine(args.issueUrl)}${locationLine(args)}`
  ]
  const note = args.note?.trim()
  if (note) {
    lines.push('', note)
  }
  return lines.join('\n')
}

/**
 * Map the composer's mentored selection onto the post-create request. Returns
 * undefined unless both agents are picked — a half-configured pair never
 * reaches the runtime.
 */
export function mentoredLaunchRequest(
  selection: MentoredLaunchSelection | undefined,
  workerAgent: TuiAgent | null
): MentoredLaunchRequest | undefined {
  if (workerAgent === null || selection?.mentorAgent == null) {
    return undefined
  }
  return {
    mentorAgent: selection.mentorAgent,
    layout: selection.layout,
    ...(selection.mentorModel ? { mentorModel: selection.mentorModel } : {})
  }
}

/** The launch request the post-create step carries: enough to rebuild both prompts. */
export type MentoredLaunchRequest = {
  mentorAgent: TuiAgent
  layout: MentoredLaunchLayout
  /** One-shot model override picked from the Mentor's quota-routing recommendation. */
  mentorModel?: string | null
}
