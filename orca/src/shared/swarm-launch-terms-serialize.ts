import type { SwarmLaunchTerms, SwarmTermGrant } from './swarm-launch-terms'
import {
  formatSwarmTermDeadline,
  formatSwarmTermGrant,
  formatUsdAmount
} from './swarm-launch-term-format'

/**
 * Render the terms as the text the Coordinator brief carries.
 *
 * Only configured items are written out, and the block says so once. Two reasons:
 * - an unset item has no line, so the brief's existing rule ("anything not covered is not
 *   authorized") stays the single answer for it — no second, contradicting "未确认" sentence;
 * - "unset" and "unlimited" therefore cannot be read as each other, because unlimited writes an
 *   explicit line of its own while unset writes none.
 *
 * With nothing configured but the supplement, the output is exactly that text; with nothing at
 * all it is empty, which makes `buildSwarmLaunchPrompt` fall back to its ask-first wording. Both
 * keep a profile that never used the fields on the brief it had before the form existed.
 */
export function serializeSwarmLaunchTerms(terms: SwarmLaunchTerms): string {
  const lines: string[] = []
  if (terms.budget.mode === 'usd') {
    lines.push(`预算：${formatUsdAmount(terms.budget.usd)} 上限`)
  } else if (terms.budget.mode === 'unlimited') {
    lines.push('预算：不限额（用户明确选择）')
  }
  const deadline = formatSwarmTermDeadline(terms.deadline)
  if (deadline) {
    lines.push(`截止时间：${deadline}`)
  }
  if (terms.attemptsPerTask !== null) {
    lines.push(`每 Task 尝试上限：${terms.attemptsPerTask} 次（含首次尝试）`)
  }
  const rootLines = serializeWritableRoots(terms)
  if (rootLines) {
    lines.push(`可写根（执行主机绝对路径）：${rootLines}`)
  }
  const grantLines = serializeGrants(terms)
  if (grantLines.length > 0) {
    lines.push('操作授权：', ...grantLines)
  }
  const supplement = terms.supplement.trim()
  if (lines.length === 0) {
    return supplement
  }
  const header = '本次启动授权（结构化表单，未列出的项一律按未授权处理）：'
  return supplement
    ? [header, ...lines, `补充条款（仅补充，不改变以上各项）：${supplement}`].join('\n')
    : [header, ...lines].join('\n')
}

/** Each root carries its role, so the Coordinator does not have to guess which path is which. */
function serializeWritableRoots(terms: SwarmLaunchTerms): string {
  const { devWorktree, evidenceArchive, ledger, extra } = terms.writableRoots
  const roots: string[] = []
  if (devWorktree.trim()) {
    roots.push(`${devWorktree.trim()}（开发 worktree）`)
  }
  if (evidenceArchive.trim()) {
    roots.push(`${evidenceArchive.trim()}（证据归档）`)
  }
  if (ledger.trim()) {
    roots.push(`${ledger.trim()}（台账）`)
  }
  for (const root of extra) {
    if (root.trim()) {
      roots.push(`${root.trim()}（额外）`)
    }
  }
  return roots.join('、')
}

/** One line per answered grant; an unanswered action is not printed and so cannot be granted. */
function serializeGrants(terms: SwarmLaunchTerms): string[] {
  const { permissions } = terms
  const grants: [string, SwarmTermGrant][] = [
    ['仅交付', permissions.deliver],
    ['开 PR', permissions.openPullRequest],
    ['合并', permissions.merge],
    ['发布控制面', permissions.publishControlPlane],
    ['切换控制面指针', permissions.switchControlPlanePointer],
    ['重启服务', permissions.restartService],
    ['启动隔离 dev runtime', permissions.startIsolatedDevRuntime],
    ['在生产 runtime 执行对照操作', permissions.productionRuntimeContrast]
  ]
  const lines: string[] = []
  for (const [label, grant] of grants) {
    if (grant === 'unset') {
      continue
    }
    const target =
      label === '合并' && grant === 'allow' && permissions.mergeTargetBranch.trim()
        ? `（目标分支 ${permissions.mergeTargetBranch.trim()}）`
        : ''
    lines.push(`- ${label}：${formatSwarmTermGrant(grant)}${target}`)
  }
  return lines
}
