import { MAX_SWARM_TERM_ATTEMPTS, MAX_SWARM_TERM_USD } from './swarm-launch-term-limits'
import type { SwarmLaunchTerms } from './swarm-launch-terms'
import { isAbsoluteExecutionPath, parseSwarmTermDeadline } from './swarm-launch-term-format'

/** Fields a validation issue can point at, so the form can place the message next to the input. */
export type SwarmLaunchTermsField =
  | 'budget'
  | 'deadline'
  | 'attemptsPerTask'
  | 'writableRoots'
  | 'mergeTargetBranch'
  | 'supplement'

export type SwarmLaunchTermsIssueCode =
  | 'budget_amount_invalid'
  | 'deadline_format_invalid'
  | 'deadline_expired'
  | 'attempts_invalid'
  | 'path_not_absolute'
  | 'merge_target_required'
  | 'term_conflict'

/** A code plus its parameters; the settings copy module owns the wording and the translation. */
export type SwarmLaunchTermsIssue = {
  code: SwarmLaunchTermsIssueCode
  field: SwarmLaunchTermsField
  /** The offending value (a path, an amount, a phrase), for the message; never a sentence. */
  detail?: string
}

const CONFLICT_AMOUNT = /(?:USD|\$|美元)\s*([0-9]+(?:\.[0-9]{1,2})?)/gi
const CONFLICT_UNLIMITED = /不限额|不限预算|unlimited|no limit/i
// Why the lookbehind: "不允许合并" contains "允许合并", so an allow phrase only counts when it is
// not itself negated by the character in front of it. This is the whole reason the check is a
// narrow phrase list instead of a wider keyword search.
const CONFLICT_MERGE_ALLOW =
  /(?<![不未])允许合并|(?<![不未])可以合并|合并已授权|allow(?:ed)? to merge/i
const CONFLICT_MERGE_FORBID = /禁止合并|不允许合并|不得合并|do not merge|no merging/i
const CONFLICT_DEPLOY_ALLOW =
  /(?<![不未])允许(?:发布|部署)|(?<![不未])可以(?:发布|部署)|已授权(?:发布|部署)/i
const CONFLICT_DEPLOY_FORBID =
  /禁止(?:发布|部署)|不得(?:发布|部署)|不允许(?:发布|部署)|do not (?:publish|deploy)/i

/**
 * Contradictions between the supplement and the fields.
 *
 * Deliberately phrase-level, not semantic: only an explicit amount, an explicit "unlimited" and
 * the explicit allow/forbid wordings are matched. A missed phrasing is a missed *warning*, so this
 * stays a narrow check with a documented boundary rather than an over-claiming parser. It also only
 * fires against a field that actually spoke — for an unset field the prose is the only statement,
 * so there is nothing to contradict.
 */
export function findSwarmLaunchTermsConflicts(terms: SwarmLaunchTerms): SwarmLaunchTermsIssue[] {
  const text = terms.supplement.trim()
  if (!text) {
    return []
  }
  const issues: SwarmLaunchTermsIssue[] = []
  const conflict = (detail: string): void => {
    issues.push({ code: 'term_conflict', field: 'supplement', detail })
  }
  if (terms.budget.mode === 'usd') {
    for (const match of text.matchAll(CONFLICT_AMOUNT)) {
      const amount = Number(match[1])
      if (Number.isFinite(amount) && amount !== terms.budget.usd) {
        conflict(match[0])
        break
      }
    }
    if (CONFLICT_UNLIMITED.test(text)) {
      conflict(CONFLICT_UNLIMITED.exec(text)?.[0] ?? 'unlimited')
    }
  }
  if (terms.permissions.merge === 'forbid' && CONFLICT_MERGE_ALLOW.test(text)) {
    conflict(CONFLICT_MERGE_ALLOW.exec(text)?.[0] ?? 'merge')
  }
  if (terms.permissions.merge === 'allow' && CONFLICT_MERGE_FORBID.test(text)) {
    conflict(CONFLICT_MERGE_FORBID.exec(text)?.[0] ?? 'merge')
  }
  const publishAllowsEither =
    terms.permissions.publishControlPlane === 'allow' ||
    terms.permissions.restartService === 'allow'
  const publishForbidsEither =
    terms.permissions.publishControlPlane === 'forbid' ||
    terms.permissions.restartService === 'forbid'
  if (publishForbidsEither && CONFLICT_DEPLOY_ALLOW.test(text)) {
    conflict(CONFLICT_DEPLOY_ALLOW.exec(text)?.[0] ?? 'deploy')
  }
  if (publishAllowsEither && CONFLICT_DEPLOY_FORBID.test(text)) {
    conflict(CONFLICT_DEPLOY_FORBID.exec(text)?.[0] ?? 'deploy')
  }
  return issues
}

/**
 * Everything that must be fixed before the terms may be saved.
 *
 * A clean result does not mean "authorized": unset fields are legal and mean "not confirmed". What
 * it does mean is that no value is malformed and no two sources disagree, so the form cannot
 * quietly write an authorization the user did not mean.
 */
export function validateSwarmLaunchTerms(
  terms: SwarmLaunchTerms,
  options: { now?: Date } = {}
): SwarmLaunchTermsIssue[] {
  const issues: SwarmLaunchTermsIssue[] = []
  issues.push(...validateBudget(terms))
  issues.push(...validateDeadline(terms, options.now ?? new Date()))
  issues.push(...validateAttempts(terms))
  issues.push(...validateWritableRoots(terms))
  if (terms.permissions.merge === 'allow' && !terms.permissions.mergeTargetBranch.trim()) {
    issues.push({ code: 'merge_target_required', field: 'mergeTargetBranch' })
  }
  issues.push(...findSwarmLaunchTermsConflicts(terms))
  return issues
}

function validateBudget(terms: SwarmLaunchTerms): SwarmLaunchTermsIssue[] {
  if (terms.budget.mode !== 'usd') {
    return []
  }
  const usd = terms.budget.usd
  // Why the decimals check: the brief prints a money amount, so a third decimal is a value the
  // user cannot see in the summary they confirmed.
  const hasTwoDecimals = Math.abs(usd * 100 - Math.round(usd * 100)) < 1e-9
  return !Number.isFinite(usd) || usd <= 0 || usd > MAX_SWARM_TERM_USD || !hasTwoDecimals
    ? [{ code: 'budget_amount_invalid', field: 'budget', detail: String(usd) }]
    : []
}

function validateDeadline(terms: SwarmLaunchTerms, now: Date): SwarmLaunchTermsIssue[] {
  if (!terms.deadline.trim()) {
    return []
  }
  const parsed = parseSwarmTermDeadline(terms.deadline)
  if (!parsed) {
    return [{ code: 'deadline_format_invalid', field: 'deadline', detail: terms.deadline }]
  }
  return parsed.date.getTime() <= now.getTime()
    ? [{ code: 'deadline_expired', field: 'deadline', detail: terms.deadline }]
    : []
}

function validateAttempts(terms: SwarmLaunchTerms): SwarmLaunchTermsIssue[] {
  const attempts = terms.attemptsPerTask
  if (attempts === null) {
    return []
  }
  const valid =
    Number.isSafeInteger(attempts) && attempts >= 1 && attempts <= MAX_SWARM_TERM_ATTEMPTS
  return valid
    ? []
    : [{ code: 'attempts_invalid', field: 'attemptsPerTask', detail: String(attempts) }]
}

function validateWritableRoots(terms: SwarmLaunchTerms): SwarmLaunchTermsIssue[] {
  const { devWorktree, evidenceArchive, ledger, extra } = terms.writableRoots
  const roots: [string, string][] = [
    ['devWorktree', devWorktree],
    ['evidenceArchive', evidenceArchive],
    ['ledger', ledger],
    ...extra.map((entry, index) => [`extra[${index}]`, entry] as [string, string])
  ]
  const issues: SwarmLaunchTermsIssue[] = []
  for (const [label, path] of roots) {
    if (path.trim() && !isAbsoluteExecutionPath(path)) {
      issues.push({ code: 'path_not_absolute', field: 'writableRoots', detail: label })
    }
  }
  return issues
}
