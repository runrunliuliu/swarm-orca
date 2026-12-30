import fs from 'node:fs'
import path from 'node:path'
import {
  autoEvolvePoolResumeCandidates,
  autoEvolvePoolResumeKey,
  isCircuitBreakAutoEvolveStop,
  type AutoEvolveAttentionAlert,
  type AutoEvolveAttentionPhase,
  type AutoEvolveAttentionState,
  type AutoEvolveAttentionTarget,
  type AutoEvolveCenterSnapshot
} from '../../shared/auto-evolve-center-types'

export const AUTO_EVOLVE_ATTENTION_FILENAME = 'auto-evolve-attention.json'
export const DEFAULT_EXPIRING_WINDOW_MS = 15 * 60_000
export const MIN_SNOOZE_DELAY_MS = 60_000
export const MAX_SNOOZE_DELAY_MS = 24 * 60 * 60_000

export const isCircuitBreakStop = isCircuitBreakAutoEvolveStop

type PersistedSnooze = {
  key: string
  source: AutoEvolveAttentionAlert['source']
  entityId: string
  version: string
  snoozedUntil: number
  deadlineAt: number | null
}

type PersistedAttentionStore = {
  schemaVersion: 1
  snoozes: PersistedSnooze[]
}

export type SystemNotificationPayload = {
  dedupeKey: string
  title: string
  body: string
  target: AutoEvolveAttentionTarget
}

export type SystemNotificationDeliveryResult = {
  delivered: boolean
  permissionBlocked?: boolean
}

export type AutoEvolveAttentionDependencies = {
  now?: () => number
  expiringWindowMs?: number
  storagePath?: string | null
  isNotificationsEnabled?: () => boolean
  deliverSystemNotification?: (
    payload: SystemNotificationPayload
  ) => SystemNotificationDeliveryResult | Promise<SystemNotificationDeliveryResult>
  onStateChange?: (state: AutoEvolveAttentionState) => void
  scheduleTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearScheduledTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

type CandidateAlert = Omit<AutoEvolveAttentionAlert, 'phase' | 'snoozedUntil' | 'firstSeenAt'> & {
  expiring: boolean
}

function sanitizeSystemNotification(alert: AutoEvolveAttentionAlert): {
  title: string
  body: string
} {
  // Default privacy policy: never include raw issue bodies, prompts, or host paths.
  const projectSuffix = alert.project ? ` (${alert.project})` : ''
  switch (alert.kind) {
    case 'decision_expiring':
      return {
        title: 'Auto Evolve: Decision expiring soon',
        body: `A pending decision${projectSuffix} is nearing its deadline. Click to review.`
      }
    case 'decision_blocked':
      return {
        title: 'Auto Evolve: Decision needed',
        body: `A task${projectSuffix} requires your decision before continuing. Click to inspect.`
      }
    case 'circuit_break':
      if (alert.target.poolId) {
        return {
          title: 'Auto Evolve: Guardrail pool resume ready',
          body: `A guardrail-stopped pool${projectSuffix} is admitted and can be resumed manually. Click to inspect activity.`
        }
      }
      return {
        title: 'Auto Evolve: Guardrail stop triggered',
        body: `Automation paused by guardrail${projectSuffix}. Click to inspect activity.`
      }
    case 'pool_resume':
      return {
        title: 'Auto Evolve: Pool resume ready',
        body: `A quota pool${projectSuffix} is admitted and can be resumed manually. Click to inspect activity.`
      }
    case 'review_batch': {
      const count = alert.count ?? 1
      return {
        title: 'Auto Evolve: Reviews ready',
        body: `${count} completed ${count === 1 ? 'task is' : 'tasks are'} ready for review.`
      }
    }
    case 'delivery_blocked':
      return {
        title: 'Auto Evolve: Delivery needs attention',
        body: `A delivery${projectSuffix} is blocked and needs a human. Click to inspect.`
      }
  }
}

function extractCandidates(
  snapshot: AutoEvolveCenterSnapshot,
  now: number,
  expiringWindowMs: number
): CandidateAlert[] {
  const candidates: CandidateAlert[] = []

  // 1. Group active unexpired decisions by decision.key.
  const decisionGroups = new Map<
    string,
    {
      ids: string[]
      validUntil: number
      project?: string
      repo: string
      issue: number
      question: string
    }
  >()
  for (const item of snapshot.items) {
    if (item.kind !== 'decision' || !item.decision) {
      continue
    }
    if (item.decision.validUntil <= now) {
      continue
    }
    const existing = decisionGroups.get(item.decision.key)
    if (existing) {
      existing.ids.push(item.id)
      existing.validUntil = Math.min(existing.validUntil, item.decision.validUntil)
      continue
    }
    decisionGroups.set(item.decision.key, {
      ids: [item.id],
      validUntil: item.decision.validUntil,
      project: item.project,
      repo: item.repo,
      issue: item.issue,
      question: item.decision.question
    })
  }

  for (const [decisionKey, group] of decisionGroups) {
    const version = `${[...group.ids].sort().join(',')}:${String(group.validUntil)}`
    const expiring = group.validUntil - now <= expiringWindowMs
    const count = group.ids.length
    candidates.push({
      key: `decision:${decisionKey}`,
      source: 'decision',
      entityId: decisionKey,
      version,
      kind: expiring ? 'decision_expiring' : 'decision_blocked',
      title: expiring ? 'Decision expiring soon' : 'Decision needed',
      summary:
        count > 1
          ? `${count} tasks waiting on a decision${group.project ? ` · ${group.project}` : ''}`
          : `#${group.issue}${group.project ? ` · ${group.project}` : ''}`,
      repo: group.repo,
      project: group.project,
      issue: group.issue,
      deadlineAt: group.validUntil,
      count,
      target: {
        view: 'decisions',
        repo: group.repo,
        issue: group.issue,
        decisionKey
      },
      expiring
    })
  }

  // 2. Stop alerts. Pools admitted for manual resume get one combined
  // repo+pool candidate (#712); circuit-break pools keep kind 'circuit_break'
  // with a pool target so the guardrail reason and resume transition stay one row.
  const poolResumeCandidates = autoEvolvePoolResumeCandidates(snapshot.stops)
  const resumePoolKeys = new Set(poolResumeCandidates.map((candidate) => candidate.key))
  const seenStops = new Set<string>()
  for (const stop of snapshot.stops ?? []) {
    if (!isCircuitBreakStop(stop)) {
      continue
    }
    const poolKey = autoEvolvePoolResumeKey(stop)
    if (poolKey !== null && resumePoolKeys.has(poolKey)) {
      continue
    }
    const entityId = [stop.repo, stop.scope ?? '', stop.target ?? '', stop.code].join('|')
    if (seenStops.has(entityId)) {
      continue
    }
    seenStops.add(entityId)
    const version = `${stop.triggeredAt ?? 0}:${stop.reason ?? ''}`
    candidates.push({
      key: `stop:${entityId}`,
      source: 'stop',
      entityId,
      version,
      kind: 'circuit_break',
      title: 'Automation guardrail stop',
      summary: `${stop.code.replace(/_/g, ' ')}${stop.project ? ` · ${stop.project}` : ''}`,
      repo: stop.repo,
      project: stop.project,
      deadlineAt: null,
      target: {
        view: 'activity',
        repo: stop.repo
      },
      expiring: false
    })
  }
  for (const candidate of poolResumeCandidates) {
    const stop = candidate.stop
    const entityId = `pool-resume|${candidate.key}`
    candidates.push({
      key: `stop:${entityId}`,
      source: 'stop',
      entityId,
      // Admission presence is the version: representative stop metadata may
      // churn (reason/order/poolObservedAt) without re-alerting (#712).
      version: 'admitted',
      kind: candidate.circuitBreak ? 'circuit_break' : 'pool_resume',
      title: candidate.circuitBreak ? 'Guardrail pool resume ready' : 'Pool resume ready',
      summary: `Pool ${candidate.poolId} · ${stop.code.replace(/_/g, ' ')}${
        stop.project ? ` · ${stop.project}` : ''
      }`,
      repo: candidate.repo,
      project: stop.project,
      deadlineAt: null,
      target: {
        view: 'activity',
        repo: candidate.repo,
        poolId: candidate.poolId
      },
      expiring: false
    })
  }

  // 3. Aggregate ordinary reviews into a single batch alert.
  const reviews = snapshot.items.filter((item) => item.kind === 'review')
  if (reviews.length > 0) {
    const sortedIds = reviews.map((item) => item.id).sort()
    const version = sortedIds.join(',')
    const projects = [...new Set(reviews.map((item) => item.project || item.repo).filter(Boolean))]
    candidates.push({
      key: 'review:batch',
      source: 'review',
      entityId: 'batch',
      version,
      kind: 'review_batch',
      title: 'Reviews ready',
      summary:
        projects.length === 1
          ? `${reviews.length} ready for review · ${projects[0]}`
          : `${reviews.length} ready for review across ${projects.length} projects`,
      project: projects.length === 1 ? projects[0] : undefined,
      deadlineAt: null,
      count: reviews.length,
      target: {
        view: 'reviews'
      },
      expiring: false
    })
  }

  // 4. AD6 (issue #701): human-needed delivery blocks. Only codes the backend
  // marks `humanNeeded` alert — transient backoff stays silent. The version
  // carries requestKey+reason+stageAt so a NEW blocked request re-alerts while
  // the same block keeps one row.
  const seenDeliveryEntities = new Set<string>()
  for (const item of snapshot.items) {
    const queue = item.deliveryQueue
    if (!queue || queue.humanNeeded !== true) {
      continue
    }
    const entityId =
      item.taskKey || item.delivery?.taskKey || queue.requestKey || item.id
    if (seenDeliveryEntities.has(entityId)) {
      continue
    }
    seenDeliveryEntities.add(entityId)
    const reason = (queue.attention ?? 'blocked').replace(/_/g, ' ')
    candidates.push({
      key: `delivery:${entityId}`,
      source: 'delivery',
      entityId,
      version: `${queue.requestKey ?? ''}:${queue.attention ?? ''}:${queue.stageAt ?? 0}`,
      kind: 'delivery_blocked',
      title: 'Delivery needs attention',
      summary: `#${item.issue}${item.project ? ` · ${item.project}` : ''} · ${reason}`,
      repo: item.repo,
      project: item.project,
      issue: item.issue,
      deadlineAt: null,
      target: {
        view: 'reviews',
        repo: item.repo,
        issue: item.issue,
        itemId: item.id
      },
      expiring: false
    })
  }

  return candidates
}

function dedupeTuple(
  source: AutoEvolveAttentionAlert['source'],
  entityId: string,
  version: string,
  phase: string
): string {
  return `${source}|${entityId}|${version}|${phase}`
}

export class AutoEvolveAttentionCoordinator {
  private readonly now: () => number
  private readonly expiringWindowMs: number
  private readonly storagePath: string | null
  private readonly isNotificationsEnabled: () => boolean
  private readonly deliverSystemNotification?: AutoEvolveAttentionDependencies['deliverSystemNotification']
  private readonly onStateChange?: (state: AutoEvolveAttentionState) => void
  private readonly scheduleTimer: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  private readonly clearScheduledTimer: (timer: ReturnType<typeof setTimeout>) => void

  private initialized = false
  private permissionBlocked = false
  private lastSnapshot: AutoEvolveCenterSnapshot | null = null
  private readonly notifiedKeys = new Set<string>()
  private readonly notifiedPoolTargets = new Set<string>()
  private readonly dismissedVersions = new Map<string, string>()
  private readonly firstSeenByKey = new Map<string, number>()
  private readonly snoozes = new Map<string, PersistedSnooze>()
  private readonly snoozeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private state: AutoEvolveAttentionState

  constructor(deps: AutoEvolveAttentionDependencies = {}) {
    this.now = deps.now ?? (() => Date.now())
    this.expiringWindowMs = deps.expiringWindowMs ?? DEFAULT_EXPIRING_WINDOW_MS
    this.storagePath = deps.storagePath ?? null
    this.isNotificationsEnabled = deps.isNotificationsEnabled ?? (() => true)
    this.deliverSystemNotification = deps.deliverSystemNotification
    this.onStateChange = deps.onStateChange
    this.scheduleTimer = deps.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearScheduledTimer = deps.clearScheduledTimer ?? ((timer) => clearTimeout(timer))
    this.state = {
      alerts: [],
      snoozed: [],
      permissionBlocked: false,
      updatedAt: this.now()
    }
    this.loadPersistedSnoozes()
  }

  getState(): AutoEvolveAttentionState {
    return this.state
  }

  dispose(): void {
    for (const timer of this.snoozeTimers.values()) {
      this.clearScheduledTimer(timer)
    }
    this.snoozeTimers.clear()
  }

  ingestSnapshot(snapshot: AutoEvolveCenterSnapshot): AutoEvolveAttentionState {
    this.lastSnapshot = snapshot
    return this.reconcile(snapshot)
  }

  /** Local snooze only: adjusts reminder time without modifying backend request or deadline. */
  snooze(key: string, delayMs: number): AutoEvolveAttentionState {
    const clampedDelay = Math.max(MIN_SNOOZE_DELAY_MS, Math.min(delayMs, MAX_SNOOZE_DELAY_MS))
    const currentAlert =
      this.state.alerts.find((item) => item.key === key) ??
      this.state.snoozed.find((item) => item.key === key)
    if (!currentAlert) {
      return this.state
    }
    const now = this.now()
    if (currentAlert.deadlineAt != null && currentAlert.deadlineAt <= now) {
      return this.state
    }
    const snoozedUntil = now + clampedDelay
    const entry: PersistedSnooze = {
      key: currentAlert.key,
      source: currentAlert.source,
      entityId: currentAlert.entityId,
      version: currentAlert.version,
      snoozedUntil,
      deadlineAt: currentAlert.deadlineAt ?? null
    }
    this.snoozes.set(key, entry)
    this.dismissedVersions.delete(key)
    this.armSnoozeTimer(entry)
    this.persistSnoozes()
    if (this.lastSnapshot) {
      return this.reconcile(this.lastSnapshot)
    }
    return this.state
  }

  dismiss(key: string): AutoEvolveAttentionState {
    const currentAlert =
      this.state.alerts.find((item) => item.key === key) ??
      this.state.snoozed.find((item) => item.key === key)
    if (!currentAlert) {
      return this.state
    }
    this.dismissedVersions.set(key, currentAlert.version)
    this.clearSnooze(key)
    this.persistSnoozes()
    if (this.lastSnapshot) {
      return this.reconcile(this.lastSnapshot)
    }
    return this.state
  }

  /** Manually advance/check due timers (useful for deterministic tests and periodic sweeps). */
  tick(): AutoEvolveAttentionState {
    if (!this.lastSnapshot) {
      return this.state
    }
    return this.reconcile(this.lastSnapshot)
  }

  private reconcile(snapshot: AutoEvolveCenterSnapshot): AutoEvolveAttentionState {
    const now = this.now()
    const candidates = extractCandidates(snapshot, now, this.expiringWindowMs)
    const candidateByKey = new Map(candidates.map((item) => [item.key, item]))

    // Prune resolved, expired, or version-changed snoozes and dismissals.
    let snoozesChanged = false
    for (const [key, entry] of this.snoozes.entries()) {
      const candidate = candidateByKey.get(key)
      const expired = entry.deadlineAt !== null && entry.deadlineAt <= now
      if (!candidate || expired || candidate.version !== entry.version) {
        this.clearSnooze(key)
        snoozesChanged = true
      }
    }
    for (const [key, version] of this.dismissedVersions.entries()) {
      const candidate = candidateByKey.get(key)
      if (!candidate || candidate.version !== version) {
        this.dismissedVersions.delete(key)
      }
    }
    for (const key of this.firstSeenByKey.keys()) {
      if (!candidateByKey.has(key)) {
        this.firstSeenByKey.delete(key)
      }
    }
    const presentPoolTargetKeys = new Set(
      candidates.filter((candidate) => candidate.target.poolId).map((candidate) => candidate.key)
    )
    for (const key of this.notifiedPoolTargets) {
      if (!presentPoolTargetKeys.has(key)) {
        this.notifiedPoolTargets.delete(key)
      }
    }

    const activeAlerts: AutoEvolveAttentionAlert[] = []
    const snoozedAlerts: AutoEvolveAttentionAlert[] = []
    const pendingNotifications: { alert: AutoEvolveAttentionAlert; dedupeKey: string }[] = []

    const isFirstLoad = !this.initialized

    for (const candidate of candidates) {
      const firstSeenAt = this.firstSeenByKey.get(candidate.key) ?? now
      this.firstSeenByKey.set(candidate.key, firstSeenAt)

      if (this.dismissedVersions.get(candidate.key) === candidate.version) {
        continue
      }

      const snooze = this.snoozes.get(candidate.key)
      if (snooze && snooze.version === candidate.version) {
        if (snooze.snoozedUntil > now) {
          this.armSnoozeTimer(snooze)
          snoozedAlerts.push({
            ...candidate,
            phase: candidate.expiring ? 'expiring' : 'initial',
            snoozedUntil: snooze.snoozedUntil,
            firstSeenAt
          })
          continue
        }
        // Snooze is due: clear it and promote to snooze_due alert (fires even on restart!).
        this.clearSnooze(candidate.key)
        snoozesChanged = true
        const alert: AutoEvolveAttentionAlert = {
          ...candidate,
          phase: 'snooze_due',
          snoozedUntil: null,
          firstSeenAt
        }
        activeAlerts.push(alert)
        const key = dedupeTuple(
          alert.source,
          alert.entityId,
          alert.version,
          `snooze_due:${snooze.snoozedUntil}`
        )
        if (!this.notifiedKeys.has(key)) {
          this.notifiedKeys.add(key)
          pendingNotifications.push({ alert, dedupeKey: key })
        }
        if (alert.target.poolId) {
          this.notifiedPoolTargets.add(alert.key)
        }
        continue
      }

      const phase: AutoEvolveAttentionPhase = candidate.expiring ? 'expiring' : 'initial'
      const alert: AutoEvolveAttentionAlert = {
        ...candidate,
        phase,
        snoozedUntil: null,
        firstSeenAt
      }
      activeAlerts.push(alert)

      if (alert.target.poolId) {
        // Pool resume reminders notify once per continuous repo+pool admission
        // and again after the candidate disappears (admission loss / resume / stop clear).
        if (isFirstLoad) {
          this.notifiedPoolTargets.add(alert.key)
        } else if (!this.notifiedPoolTargets.has(alert.key)) {
          this.notifiedPoolTargets.add(alert.key)
          pendingNotifications.push({
            alert,
            dedupeKey: `pool-target|${alert.key}`
          })
        }
        continue
      }

      const key = dedupeTuple(alert.source, alert.entityId, alert.version, phase)
      if (isFirstLoad) {
        // First load establishes baseline without popping up historical alerts.
        this.notifiedKeys.add(key)
      } else if (!this.notifiedKeys.has(key)) {
        this.notifiedKeys.add(key)
        pendingNotifications.push({ alert, dedupeKey: key })
      }
    }

    this.initialized = true
    if (snoozesChanged) {
      this.persistSnoozes()
    }

    this.state = {
      alerts: activeAlerts,
      snoozed: snoozedAlerts,
      permissionBlocked: this.permissionBlocked,
      updatedAt: now
    }
    this.onStateChange?.(this.state)

    for (const item of pendingNotifications) {
      this.dispatchNotification(item.alert, item.dedupeKey)
    }

    return this.state
  }

  private dispatchNotification(alert: AutoEvolveAttentionAlert, dedupeKey: string): void {
    if (!this.isNotificationsEnabled() || !this.deliverSystemNotification) {
      return
    }
    const { title, body } = sanitizeSystemNotification(alert)
    const result = this.deliverSystemNotification({
      dedupeKey,
      title,
      body,
      target: alert.target
    })
    const applyOutcome = (outcome: SystemNotificationDeliveryResult): void => {
      if (outcome.permissionBlocked && !this.permissionBlocked) {
        this.permissionBlocked = true
        this.state = {
          ...this.state,
          permissionBlocked: true,
          updatedAt: this.now()
        }
        this.onStateChange?.(this.state)
      } else if (outcome.delivered && this.permissionBlocked) {
        this.permissionBlocked = false
        this.state = {
          ...this.state,
          permissionBlocked: false,
          updatedAt: this.now()
        }
        this.onStateChange?.(this.state)
      }
    }
    if (result instanceof Promise) {
      void result.then(applyOutcome, () => undefined)
    } else {
      applyOutcome(result)
    }
  }

  private armSnoozeTimer(entry: PersistedSnooze): void {
    const existing = this.snoozeTimers.get(entry.key)
    if (existing) {
      this.clearScheduledTimer(existing)
    }
    const delay = Math.max(0, entry.snoozedUntil - this.now())
    const timer = this.scheduleTimer(() => {
      this.snoozeTimers.delete(entry.key)
      this.tick()
    }, delay)
    this.snoozeTimers.set(entry.key, timer)
  }

  private clearSnooze(key: string): void {
    this.snoozes.delete(key)
    const timer = this.snoozeTimers.get(key)
    if (timer) {
      this.clearScheduledTimer(timer)
      this.snoozeTimers.delete(key)
    }
  }

  private loadPersistedSnoozes(): void {
    if (!this.storagePath) {
      return
    }
    try {
      const raw = fs.readFileSync(this.storagePath, 'utf8')
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: every consumed field is validated below before use; the file is coordinator-written, not user input.
      const parsed = JSON.parse(raw) as Partial<PersistedAttentionStore>
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.snoozes)) {
        return
      }
      const now = this.now()
      for (const item of parsed.snoozes) {
        if (
          !item ||
          typeof item.key !== 'string' ||
          typeof item.entityId !== 'string' ||
          typeof item.version !== 'string' ||
          typeof item.snoozedUntil !== 'number'
        ) {
          continue
        }
        if (item.deadlineAt !== null && typeof item.deadlineAt === 'number' && item.deadlineAt <= now) {
          continue
        }
        this.snoozes.set(item.key, {
          key: item.key,
          source: item.source,
          entityId: item.entityId,
          version: item.version,
          snoozedUntil: item.snoozedUntil,
          deadlineAt: typeof item.deadlineAt === 'number' ? item.deadlineAt : null
        })
      }
    } catch {
      // Missing or corrupt persisted snooze store degrades cleanly to empty.
    }
  }

  private persistSnoozes(): void {
    if (!this.storagePath) {
      return
    }
    const payload: PersistedAttentionStore = {
      schemaVersion: 1,
      snoozes: [...this.snoozes.values()]
    }
    try {
      fs.mkdirSync(path.dirname(this.storagePath), { recursive: true })
      fs.writeFileSync(this.storagePath, JSON.stringify(payload, null, 2), 'utf8')
    } catch {
      // Best-effort local reminder persistence; never blocks core state updates.
    }
  }
}
