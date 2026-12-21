import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterHealth,
  AutoEvolveCenterSnapshot,
  AutoEvolveHealthProject,
  AutoEvolveTickEvent,
  AutoEvolveTickLog,
  AutoEvolveTickLogEntry
} from '../../../../shared/auto-evolve-center-types'

/**
 * Grading & aggregation for the Tick Activity health panel (#414).
 * Pure functions only — the view stays a renderer of these results.
 */

export type TickGrade = 'error' | 'warn' | 'info' | 'wait' | 'ok'
export type ActivityFilter = 'all' | 'blocked' | 'progress' | 'waiting'

/** no_launch reasons that are normal backpressure, not a defect. */
const WAIT_NO_LAUNCH_REASONS = new Set([
  'concurrency_full',
  'manual_activity',
  'no_candidate',
  'launch_limit_zero',
  'writer_busy',
  'no_admitted_agent',
  'pool_held',
  'launch_hold',
  'dependency_open',
  'dependency_unverified',
  'assigned_to_human',
  'detail_unavailable'
])

const SEVERE_NO_LAUNCH_REASONS = new Set([
  'authorization_expired',
  'authorization_missing',
  'authorization_identity_mismatch',
  'runtime_identity_mismatch'
])

export function noLaunchGrade(reason: string): TickGrade {
  if (WAIT_NO_LAUNCH_REASONS.has(reason)) {
    return 'wait'
  }
  if (SEVERE_NO_LAUNCH_REASONS.has(reason)) {
    return 'error'
  }
  // Everything else fails visible: an unrecognized no_launch is a blocker
  // candidate (agent_not_authorized, worktree_scope_incomplete,
  // recommendation_changed, active_claim_held, ...), not normal waiting.
  return 'warn'
}

export function isAbnormalNoLaunch(event: AutoEvolveTickEvent): boolean {
  return event.action === 'no_launch' && noLaunchGrade(event.reason) !== 'wait'
}

export function tickReconcileErrors(
  event: AutoEvolveTickEvent
): { attemptId: string; error: string }[] {
  const detail = recordValue(event.detail)
  const rows = detail?.reconciled
  if (!Array.isArray(rows)) {
    return []
  }
  const errors: { attemptId: string; error: string }[] = []
  for (const row of rows) {
    const record = recordValue(row)
    if (record && typeof record.error === 'string' && record.error) {
      errors.push({
        attemptId: typeof record.attemptId === 'string' ? record.attemptId : '',
        error: record.error
      })
    }
  }
  return errors
}

export function gradeTickEvent(event: AutoEvolveTickEvent): TickGrade {
  switch (event.action) {
    case 'failed':
      return 'error'
    case 'paused':
      return tickReconcileErrors(event).length > 0 ? 'error' : 'warn'
    case 'launched':
    case 'resumed':
      return 'ok'
    case 'reconciled':
      // A reconcile-only tick that reports failures is an error, not progress.
      return tickReconcileErrors(event).length > 0 ? 'error' : 'info'
    case 'no_launch':
      if (tickReconcileErrors(event).length > 0) {
        return 'error'
      }
      return noLaunchGrade(event.reason)
    case 'event':
      return 'info'
  }
  return 'info'
}

// ------------------------------------------------------------- log entries

export type LogEarlyExit = {
  error: string
  at: number | null
}

function recordValue(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const record: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    record[key] = entry
  }
  return record
}

function logTimestamp(parsed: Record<string, unknown>): number | null {
  for (const key of ['finishedAt', 'endedAt', 'completedAt', 'at', 'ts', 'time']) {
    const value = parsed[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value > 1e12 ? value : value * 1000
    }
    if (typeof value === 'string') {
      const parsedMs = Date.parse(value)
      if (Number.isFinite(parsedMs)) {
        return parsedMs
      }
    }
  }
  return null
}

/** A tick.log line whose process exited before the scheduler recorded events. */
export function logEntryEarlyExit(entry: AutoEvolveTickLogEntry): LogEarlyExit | null {
  const parsed = entry.parsed
  if (!parsed) {
    return null
  }
  const result = recordValue(parsed.result)
  const rc =
    typeof parsed.rc === 'number'
      ? parsed.rc
      : typeof parsed.exitCode === 'number'
        ? parsed.exitCode
        : null
  const error =
    (typeof parsed.error === 'string' && parsed.error) ||
    (result && typeof result.error === 'string' && result.error) ||
    null
  const failed = (rc !== null && rc !== 0) || Boolean(error)
  if (!failed) {
    return null
  }
  return {
    error: error ?? `tick exited (rc=${rc ?? 'unknown'})`,
    at: logTimestamp(parsed)
  }
}

function logSpan(entry: AutoEvolveTickLogEntry): string | null {
  const parsed = entry.parsed
  if (!parsed) {
    return null
  }
  const start = parsed.startedAt ?? parsed.started_at ?? parsed.start
  const end = parsed.finishedAt ?? parsed.endedAt ?? parsed.completedAt ?? parsed.at
  const toTime = (value: unknown): string | null => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return new Date(value > 1e12 ? value : value * 1000).toLocaleTimeString()
    }
    if (typeof value === 'string') {
      const ms = Date.parse(value)
      if (Number.isFinite(ms)) {
        return new Date(ms).toLocaleTimeString()
      }
    }
    return null
  }
  const startText = toTime(start)
  const endText = toTime(end)
  if (startText && endText) {
    return `${startText} → ${endText}`
  }
  return endText ?? startText
}

/** One-line readable summary for the log tail; JSON stays one click away. */
export function logLineSummary(entry: AutoEvolveTickLogEntry): string {
  const parsed = entry.parsed
  if (!parsed) {
    return entry.raw.length > 160 ? `${entry.raw.slice(0, 160)}…` : entry.raw
  }
  const parts: string[] = []
  const rc = parsed.rc ?? parsed.exitCode
  if (typeof rc === 'number') {
    parts.push(`rc=${rc}`)
  }
  const result = recordValue(parsed.result)
  const action = result && typeof result.action === 'string' ? result.action : null
  const reason = result && typeof result.reason === 'string' ? result.reason : null
  if (action) {
    parts.push(reason ? `${action}(${reason})` : action)
  } else if (typeof parsed.error === 'string' && parsed.error) {
    parts.push(`error=${parsed.error}`)
  }
  const reconciledRows = parsed.reconciled ?? result?.reconciled
  const reconciled = Array.isArray(reconciledRows) ? reconciledRows : null
  if (reconciled) {
    const firstError = reconciled
      .map((row) => recordValue(row))
      .find((row) => row && typeof row.error === 'string' && row.error)
    if (firstError) {
      parts.push(`reconc_err=${String(firstError.error)}`)
    }
  }
  const worktrees = parsed.worktrees ?? parsed.worktreeCount
  if (Array.isArray(worktrees)) {
    parts.push(`wt=${worktrees.length}`)
  } else if (typeof worktrees === 'number') {
    parts.push(`wt=${worktrees}`)
  }
  const span = logSpan(entry)
  if (span) {
    parts.push(span)
  }
  return parts.length > 0 ? parts.join(' · ') : entry.raw.slice(0, 160)
}

// ------------------------------------------------------------- timeline

export type TimelineItem =
  | {
      kind: 'tick'
      id: string
      at: number
      event: AutoEvolveTickEvent
      grade: TickGrade
      reconcileErrors: { attemptId: string; error: string }[]
    }
  | {
      kind: 'log'
      id: string
      at: number
      entry: AutoEvolveTickLogEntry
      grade: TickGrade
      error: string
    }

/** Merge SQLite tick events with tick.log early exits into one timeline. */
export function buildTimeline(
  snapshot: AutoEvolveCenterSnapshot,
  tickLog: AutoEvolveTickLog | null
): TimelineItem[] {
  const items: TimelineItem[] = (snapshot.ticks ?? []).map((event) => ({
    kind: 'tick' as const,
    id: event.id,
    at: event.at,
    event,
    grade: gradeTickEvent(event),
    reconcileErrors: tickReconcileErrors(event)
  }))
  if (tickLog?.available) {
    for (const entry of tickLog.entries) {
      const exit = logEntryEarlyExit(entry)
      if (!exit) {
        continue
      }
      items.push({
        kind: 'log',
        id: `log-${entry.lineNumber}`,
        at: exit.at ?? tickLog.updatedAt ?? 0,
        entry,
        grade: 'error',
        error: exit.error
      })
    }
  }
  items.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
  return items
}

export function timelineFilterMatch(item: TimelineItem, filter: ActivityFilter): boolean {
  if (filter === 'all') {
    return true
  }
  if (filter === 'blocked') {
    return item.grade === 'error' || item.grade === 'warn'
  }
  if (filter === 'waiting') {
    return item.grade === 'wait'
  }
  // progress: launches, resumes and settlements
  if (item.kind === 'log') {
    return false
  }
  return (
    item.event.action === 'launched' ||
    item.event.action === 'resumed' ||
    item.event.action === 'reconciled'
  )
}

// ------------------------------------------------------------- health

const HOUR_MS = 3_600_000
const DEFAULT_TICK_INTERVAL_MS = 5 * 60_000
const ABNORMAL_STREAK_ALERT = 3

function median(values: number[]): number | null {
  if (values.length === 0) {
    return null
  }
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** Estimated scheduler cadence from recent tick spacing; null when unknown. */
export function estimateTickInterval(ticks: readonly AutoEvolveTickEvent[]): number | null {
  const times = ticks
    .filter((event) => event.kind === 'tick' && event.at > 0)
    .map((event) => event.at)
    .sort((a, b) => b - a)
    .slice(0, 12)
  const diffs: number[] = []
  for (let index = 0; index + 1 < times.length; index += 1) {
    const diff = times[index] - times[index + 1]
    if (diff > 0 && diff < HOUR_MS) {
      diffs.push(diff)
    }
  }
  return median(diffs.slice(0, 6))
}

export type HeartbeatStatus = 'ok' | 'warn' | 'stale' | 'unknown'

export function heartbeatStatus(
  lastTickAt: number | null | undefined,
  now: number,
  intervalMs: number | null
): { status: HeartbeatStatus; ageMs: number | null } {
  if (!lastTickAt || lastTickAt <= 0) {
    return { status: 'unknown', ageMs: null }
  }
  const ageMs = Math.max(0, now - lastTickAt)
  const interval = intervalMs && intervalMs > 0 ? intervalMs : DEFAULT_TICK_INTERVAL_MS
  if (ageMs <= interval * 2) {
    return { status: 'ok', ageMs }
  }
  if (ageMs <= interval * 4) {
    return { status: 'warn', ageMs }
  }
  return { status: 'stale', ageMs }
}

/** Leading run of abnormal no_launch ticks per repo (newest first). */
export function abnormalNoLaunchStreak(events: readonly AutoEvolveTickEvent[]): number {
  let streak = 0
  for (const event of events) {
    if (event.kind !== 'tick') {
      continue
    }
    if (event.action === 'no_launch' && isAbnormalNoLaunch(event)) {
      streak += 1
      continue
    }
    break
  }
  return streak
}

export type HealthVerdict = {
  level: 'action' | 'wait' | 'ok'
  title: string
  detail: string
}

const HEARTBEAT_SEVERITY: Record<HeartbeatStatus, number> = {
  unknown: 0,
  ok: 1,
  warn: 2,
  stale: 3
}

/** Per-project heartbeat, taking the worst present scheduler so one healthy
 *  project never masks another project's stalled scheduler. */
export function aggregateHeartbeat(
  projects: readonly AutoEvolveHealthProject[],
  ticks: readonly AutoEvolveTickEvent[],
  now: number
): { status: HeartbeatStatus; ageMs: number | null } {
  let worst: { status: HeartbeatStatus; ageMs: number | null } = {
    status: 'unknown',
    ageMs: null
  }
  for (const project of projects) {
    if (project.lastTickAt === null || project.lastTickAt === undefined) {
      continue
    }
    const repoEvents = ticks.filter((event) => event.repo === project.repo)
    // Each project's own cadence: a cross-project spacing must never make a
    // stalled scheduler look healthy.
    const projectInterval = estimateTickInterval(repoEvents) ?? DEFAULT_TICK_INTERVAL_MS
    const next = heartbeatStatus(project.lastTickAt, now, projectInterval)
    if (HEARTBEAT_SEVERITY[next.status] > HEARTBEAT_SEVERITY[worst.status]) {
      worst = next
    }
  }
  return worst
}

export function summarizeHealth(
  snapshot: AutoEvolveCenterSnapshot,
  now: number
): HealthVerdict | null {
  const health = snapshot.health
  if (!health) {
    return null
  }
  const projects = health.projects ?? []
  const ticks = snapshot.ticks ?? []
  const stops = snapshot.stops ?? []

  const reconcileCount = projects.reduce(
    (sum, project) => sum + (project.reconcileErrors?.length ?? 0),
    0
  )
  const runtimeMismatch = projects.some((project) => project.runtimeAligned === false)
  const globalStops = stops.filter((stop) => stop.scope === 'global')
  const poolStops = stops.filter((stop) => stop.scope === 'pool')

  const heartbeat = aggregateHeartbeat(projects, ticks, now)
  const schedulerPresent = projects.some((project) => project.schedulerPresent)

  const authAlerts = (snapshot.runs ?? []).filter((run) => {
    const remaining = run.deadlineAt - now
    return (
      remaining <= 0 ||
      remaining < HOUR_MS ||
      (run.maxStarts > 0 && run.startsUsed >= run.maxStarts)
    )
  })

  const maxStreak = projects.reduce((best, project) => {
    const repoEvents = ticks.filter((event) => event.repo === project.repo)
    return Math.max(best, abnormalNoLaunchStreak(repoEvents))
  }, 0)

  const heldSlots = projects.reduce((sum, project) => sum + (project.heldSlots ?? 0), 0)
  const activeClaims = projects.reduce((sum, project) => sum + (project.activeClaims ?? 0), 0)

  if (
    reconcileCount > 0 ||
    runtimeMismatch ||
    globalStops.length > 0 ||
    authAlerts.length > 0 ||
    maxStreak >= ABNORMAL_STREAK_ALERT ||
    (schedulerPresent && heartbeat.status === 'stale')
  ) {
    const reasons: string[] = []
    if (reconcileCount > 0) {
      reasons.push(
        translate(
          'auto.components.auto-evolve-center.activity.verdict.reconcileErrors',
          '{{count}} in-flight attempts stuck on reconcile errors holding slots',
          { count: reconcileCount }
        )
      )
    }
    if (runtimeMismatch) {
      reasons.push(
        translate(
          'auto.components.auto-evolve-center.activity.verdict.runtimeMismatch',
          'Runtime and authorization identity mismatch'
        )
      )
    }
    if (globalStops.length > 0) {
      reasons.push(
        translate(
          'auto.components.auto-evolve-center.activity.verdict.globalStops',
          '{{count}} global pause(s) awaiting action',
          { count: globalStops.length }
        )
      )
    }
    if (authAlerts.length > 0) {
      reasons.push(
        translate(
          'auto.components.auto-evolve-center.activity.verdict.authAlert',
          'Authorization expired, expiring soon, or start budget exhausted'
        )
      )
    }
    if (maxStreak >= ABNORMAL_STREAK_ALERT) {
      reasons.push(
        translate(
          'auto.components.auto-evolve-center.activity.verdict.abnormalStreak',
          '{{count}} consecutive abnormal no_launch rounds',
          { count: maxStreak }
        )
      )
    }
    if (schedulerPresent && heartbeat.status === 'stale') {
      reasons.push(
        translate(
          'auto.components.auto-evolve-center.activity.verdict.heartbeatStale',
          'Scheduler heartbeat gap'
        )
      )
    }
    return {
      level: 'action',
      title: translate(
        'auto.components.auto-evolve-center.activity.verdict.action',
        'Needs manual action'
      ),
      detail: reasons.join(' · ')
    }
  }

  if (heldSlots > 0 || activeClaims > 0 || poolStops.length > 0 || maxStreak > 0) {
    const reasons: string[] = []
    if (heldSlots > 0 || activeClaims > 0) {
      reasons.push(
        translate(
          'auto.components.auto-evolve-center.activity.verdict.slotsHeld',
          '{{count}} slot(s) held by in-flight work',
          { count: heldSlots }
        )
      )
    }
    if (poolStops.length > 0) {
      reasons.push(
        translate(
          'auto.components.auto-evolve-center.activity.verdict.poolStops',
          '{{count}} quota pool(s) yielded or paused',
          { count: poolStops.length }
        )
      )
    }
    if (maxStreak > 0) {
      reasons.push(
        translate(
          'auto.components.auto-evolve-center.activity.verdict.abnormalRecent',
          '{{count}} recent abnormal no_launch round(s)',
          { count: maxStreak }
        )
      )
    }
    return {
      level: 'wait',
      title: translate('auto.components.auto-evolve-center.activity.verdict.wait', 'Normal wait'),
      detail:
        reasons.join(' · ') ||
        translate(
          'auto.components.auto-evolve-center.activity.verdict.waitIdle',
          'Scheduler online; waiting for in-flight work to settle'
        )
    }
  }

  return {
    level: 'ok',
    title: translate('auto.components.auto-evolve-center.activity.verdict.ok', 'Running normally'),
    detail: translate(
      'auto.components.auto-evolve-center.activity.verdict.okDetail',
      'Scheduler online; no blockers or abnormal slot holds'
    )
  }
}

export type HealthKpis = {
  heartbeat: { status: HeartbeatStatus; ageMs: number | null; intervalMs: number | null }
  slots: { held: number; max: number | null }
  authorization: {
    remainingMs: number | null
    used: number | null
    max: number | null
    alert: boolean
  } | null
  pools: { admitted: number; total: number; stopped: number }
}

export function healthKpis(snapshot: AutoEvolveCenterSnapshot, now: number): HealthKpis | null {
  const health: AutoEvolveCenterHealth | undefined = snapshot.health
  if (!health) {
    return null
  }
  const projects = health.projects ?? []
  const ticks = snapshot.ticks ?? []

  const interval = estimateTickInterval(ticks)
  const heartbeat = aggregateHeartbeat(projects, ticks, now)

  const held = projects.reduce((sum, project) => sum + (project.heldSlots ?? 0), 0)
  const maxValues = projects
    .map((project) => project.maxActive)
    .filter((value): value is number => typeof value === 'number')
  const slotsMax =
    maxValues.length === projects.length && projects.length > 0
      ? maxValues.reduce((sum, value) => sum + value, 0)
      : null

  const runs = snapshot.runs ?? []
  const urgent = runs.length ? runs.reduce((a, b) => (a.deadlineAt <= b.deadlineAt ? a : b)) : null
  const authorization = urgent
    ? {
        remainingMs: urgent.deadlineAt - now,
        used: urgent.startsUsed,
        max: urgent.maxStarts,
        alert:
          urgent.deadlineAt - now <= HOUR_MS ||
          (urgent.maxStarts > 0 && urgent.startsUsed >= urgent.maxStarts)
      }
    : null

  let admitted = 0
  let total = 0
  for (const project of projects) {
    for (const pool of Object.values(project.pools ?? {})) {
      total += 1
      if (pool.admitted) {
        admitted += 1
      }
    }
  }
  const stopped = (snapshot.stops ?? []).filter((stop) => stop.scope === 'pool').length

  return {
    heartbeat: { status: heartbeat.status, ageMs: heartbeat.ageMs, intervalMs: interval },
    slots: { held, max: slotsMax },
    authorization,
    pools: { admitted, total, stopped }
  }
}

export type BlockerItem = {
  project: AutoEvolveHealthProject
  attemptId: string
  issue: number | null
  taskKey: string
  error: string
  rounds: number
  lastAt: number | null
  attemptState: string | null
  attemptReason: string | null
}

/** Reconcile-error blockers plus the held attempt they are stuck on. */
export function blockerItems(health: AutoEvolveCenterHealth | undefined): BlockerItem[] {
  if (!health) {
    return []
  }
  const items: BlockerItem[] = []
  for (const project of health.projects ?? []) {
    const running = project.running ?? []
    for (const error of project.reconcileErrors ?? []) {
      const attempt = running.find((row) => row.attemptId === error.attemptId)
      items.push({
        project,
        attemptId: error.attemptId,
        issue: error.issue ?? attempt?.issue ?? null,
        taskKey: error.taskKey || attempt?.taskKey || '',
        error: error.error,
        rounds: error.rounds ?? 1,
        lastAt: error.lastAt ?? null,
        attemptState: attempt?.state ?? null,
        attemptReason: attempt?.lastReason ?? null
      })
    }
  }
  return items
}
