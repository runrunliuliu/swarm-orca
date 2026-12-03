/**
 * Structural validation of the profile's frozen `plan` half and of a pinned reference.
 *
 * Split from `peer-trial-launch-profile.ts` so one file stays inside the repository's file-size
 * budget; the public parse entry and the field names stay there. Every rule here mirrors a bound the
 * bridge or the Runner refuses (see `rpc-contract/orchestration-peer-params.ts` and
 * `swarm/peer_swarm/plan.py`), so a profile this parser accepts cannot be one the launch path
 * rejects for a reason the operator could not see.
 */

export type FailField = (field: string, message: string) => void

export const SHA256_HEX = /^[0-9a-f]{64}$/
export const GIT_SHA = /^[0-9a-f]{40}$/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isAbsolute(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/')
}

export function isPositiveInteger(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
}

export function validatePlanSection(plan: Record<string, unknown>, fail: FailField): void {
  const allowed = [
    'trialIdPrefix',
    'task',
    'runtime',
    'baseline',
    'limits',
    'budget',
    'evaluator',
    'selection',
    'defaultWorkerDurationMs',
    'maxWorkerDurationMs'
  ]
  for (const key of Object.keys(plan)) {
    if (!allowed.includes(key)) {
      fail(`plan.${key}`, `Unknown field "${key}" in the plan section.`)
    }
  }
  if (
    typeof plan.trialIdPrefix !== 'string' ||
    !/^[A-Za-z0-9._-]{1,64}$/.test(plan.trialIdPrefix)
  ) {
    fail('plan.trialIdPrefix', 'trialIdPrefix must be 1-64 characters of [A-Za-z0-9._-].')
  }

  const task = plan.task
  if (!isRecord(task)) {
    fail('plan.task', 'plan.task is missing.')
  } else {
    if (typeof task.prompt !== 'string' || task.prompt.length === 0) {
      fail('plan.task.prompt', 'The task prompt is required.')
    }
    if (typeof task.promptSha256 !== 'string' || !SHA256_HEX.test(task.promptSha256)) {
      fail('plan.task.promptSha256', 'promptSha256 must be a lowercase sha256 hex digest.')
    }
  }

  const runtime = plan.runtime
  if (!isRecord(runtime)) {
    fail('plan.runtime', 'plan.runtime is missing.')
  } else {
    if (typeof runtime.cli !== 'string' || runtime.cli.length === 0) {
      fail('plan.runtime.cli', 'runtime.cli is required.')
    }
    if (typeof runtime.profile !== 'string' || runtime.profile.length === 0) {
      fail('plan.runtime.profile', 'runtime.profile is required.')
    }
  }

  const baseline = plan.baseline
  if (!isRecord(baseline)) {
    fail('plan.baseline', 'plan.baseline is missing.')
  } else {
    if (!isAbsolute(baseline.repo)) {
      fail('plan.baseline.repo', 'baseline.repo must be an absolute path on the execution host.')
    }
    for (const field of ['baseSha', 'scaffoldSha'] as const) {
      if (typeof baseline[field] !== 'string' || !GIT_SHA.test(baseline[field])) {
        fail(`plan.baseline.${field}`, `${field} must be a 40-character git sha.`)
      }
    }
  }

  const limits = plan.limits
  if (!isRecord(limits)) {
    fail('plan.limits', 'plan.limits is missing.')
  } else {
    const bounds: Record<string, [number, number]> = {
      controllerLimit: [1, 64],
      launchSkewMs: [0, 86_400_000],
      startupTimeoutMs: [1_000, 3_600_000],
      stopGraceMs: [0, 600_000],
      evaluatorDrainMs: [0, 600_000]
    }
    for (const [field, [low, high]] of Object.entries(bounds)) {
      const value = limits[field]
      if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high) {
        fail(`plan.limits.${field}`, `${field} must be an integer from ${low} to ${high}.`)
      }
    }
    if (!isFutureInstant(limits.trialDeadlineAt)) {
      fail(
        'plan.limits.trialDeadlineAt',
        'trialDeadlineAt must be an ISO instant with an offset; the bridge refuses a past deadline.'
      )
    }
    for (const key of Object.keys(limits)) {
      if (!(key in bounds) && key !== 'trialDeadlineAt') {
        fail(`plan.limits.${key}`, `Unknown field "${key}" in plan.limits.`)
      }
    }
  }

  const budget = plan.budget
  if (!isRecord(budget)) {
    fail('plan.budget', 'plan.budget is missing.')
  } else {
    if (!isPositiveInteger(budget.maxSubmissions, 100_000)) {
      fail('plan.budget.maxSubmissions', 'maxSubmissions must be a positive integer.')
    }
    if (
      budget.maxCostUnits !== undefined &&
      (typeof budget.maxCostUnits !== 'number' ||
        !Number.isInteger(budget.maxCostUnits) ||
        budget.maxCostUnits < 0)
    ) {
      fail('plan.budget.maxCostUnits', 'maxCostUnits must be a non-negative integer when present.')
    }
  }

  const evaluator = plan.evaluator
  if (evaluator !== null) {
    if (!isRecord(evaluator)) {
      fail('plan.evaluator', 'plan.evaluator must be an object or null.')
    } else {
      if (typeof evaluator.adapter !== 'string' || evaluator.adapter.length === 0) {
        fail('plan.evaluator.adapter', 'adapter is required.')
      }
      if (!isPositiveInteger(evaluator.version, 1000)) {
        fail('plan.evaluator.version', 'version must be an integer from 1 to 1000.')
      }
      if (typeof evaluator.configSha256 !== 'string' || !SHA256_HEX.test(evaluator.configSha256)) {
        fail('plan.evaluator.configSha256', 'configSha256 must be a sha256 hex digest.')
      }
    }
  }

  const selection = plan.selection
  if (!isRecord(selection)) {
    fail('plan.selection', 'plan.selection is missing.')
  } else {
    if (selection.direction !== 'minimize' && selection.direction !== 'maximize') {
      fail('plan.selection.direction', 'direction must be "minimize" or "maximize".')
    }
    if (
      !Array.isArray(selection.tieBreak) ||
      selection.tieBreak.length !== 2 ||
      selection.tieBreak[0] !== 'earliestAccepted' ||
      selection.tieBreak[1] !== 'candidateSha256'
    ) {
      fail(
        'plan.selection.tieBreak',
        'The tie-break order is frozen to ["earliestAccepted", "candidateSha256"].'
      )
    }
  }

  for (const field of ['defaultWorkerDurationMs', 'maxWorkerDurationMs'] as const) {
    const value = plan[field]
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 60_000 ||
      value > 604_800_000
    ) {
      fail(
        `plan.${field}`,
        `${field} must be an integer number of milliseconds from 1 to 10080 minutes.`
      )
    }
  }
  if (
    typeof plan.defaultWorkerDurationMs === 'number' &&
    typeof plan.maxWorkerDurationMs === 'number' &&
    plan.defaultWorkerDurationMs > plan.maxWorkerDurationMs
  ) {
    fail(
      'plan.defaultWorkerDurationMs',
      'The default time limit may not exceed the profile maximum.'
    )
  }
}

export function validateRef(ref: Record<string, unknown>, field: string, fail: FailField): void {
  for (const key of Object.keys(ref)) {
    if (key !== 'path' && key !== 'sha256') {
      fail(`${field}.${key}`, `Unknown field "${key}" in a pinned reference.`)
    }
  }
  if (!isAbsolute(ref.path)) {
    fail(`${field}.path`, 'A pinned reference needs an absolute path.')
  }
  if (typeof ref.sha256 !== 'string' || !SHA256_HEX.test(ref.sha256)) {
    fail(`${field}.sha256`, 'A pinned reference needs a lowercase sha256 hex digest.')
  }
}

export function isFutureInstant(value: unknown, nowMs = Date.now()): boolean {
  if (typeof value !== 'string') {
    return false
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) {
    return false
  }
  // Why an explicit offset check: Date.parse accepts a bare local date, which the bridge's
  // `z.iso.datetime({ offset: true })` refuses. A profile is not a place to be lenient.
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(value) && parsed > nowMs
}
