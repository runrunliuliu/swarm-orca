import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveMergeTrain
} from '../../../../shared/auto-evolve-center-types'

/** AD9 (issue #717): pure helpers over the read-only Merge Train projection. */

export type MergeTrainGroup = {
  /** Stable grouping key: repo + target branch. */
  key: string
  repo: string
  targetBranch: string
  train: AutoEvolveMergeTrain
}

export type MergeTrainMetricSummary = {
  merged: number | null
  pending: number
  isolated: number
  conflicts: number | null
  verifierBusy: number
  verifierTotal: number
}

function groupKey(train: AutoEvolveMergeTrain): string {
  return `${train.repo ?? ''}::${train.targetBranch ?? ''}`
}

/**
 * Trains the UI must show: enabled, or still carrying a queue/isolation list, or
 * reporting an error. Visibility mirrors the backend `build_view` contract so
 * "disabled but queued" stays reachable instead of disappearing.
 */
export function visibleMergeTrains(
  snapshot: AutoEvolveCenterSnapshot
): AutoEvolveMergeTrain[] {
  const trains = Array.isArray(snapshot.mergeTrain) ? snapshot.mergeTrain : []
  return trains.filter(
    (train) =>
      train.enabled === true ||
      (train.queue?.length ?? 0) > 0 ||
      (train.isolated?.length ?? 0) > 0 ||
      Boolean(train.error)
  )
}

export function mergeTrainGroups(snapshot: AutoEvolveCenterSnapshot): MergeTrainGroup[] {
  return visibleMergeTrains(snapshot).map((train) => ({
    key: groupKey(train),
    repo: train.repo ?? '',
    targetBranch: train.targetBranch ?? '',
    train
  }))
}

/** Whether the reserved nav slot renders the Merge Train tab at all. */
export function mergeTrainTabVisible(snapshot: AutoEvolveCenterSnapshot): boolean {
  return visibleMergeTrains(snapshot).length > 0
}

/** Badge count: isolated PRs across every visible train. */
export function mergeTrainIsolatedCount(snapshot: AutoEvolveCenterSnapshot): number {
  return visibleMergeTrains(snapshot).reduce(
    (total, train) => total + (train.isolated?.length ?? 0),
    0
  )
}

export function mergeTrainGroupLabel(group: MergeTrainGroup): string {
  const repo = group.repo || '—'
  return group.targetBranch ? `${repo} / ${group.targetBranch}` : repo
}

export function mergeTrainMetrics(train: AutoEvolveMergeTrain): MergeTrainMetricSummary {
  const metrics = train.metrics ?? {}
  const pool = train.verifierPool ?? []
  return {
    merged: metrics.merged ?? null,
    pending: metrics.queue ?? train.queue?.length ?? 0,
    isolated: train.isolated?.length ?? 0,
    conflicts: metrics.conflicts ?? null,
    verifierBusy: pool.filter((slot) => slot.inUse).length,
    verifierTotal: pool.length
  }
}

/**
 * Batches and the verifier-pool snapshot are the last tick's observation, not a
 * live in-progress read. The UI must label them with this, never as "running".
 */
export function isHistoricalObservation(train: AutoEvolveMergeTrain): boolean {
  return typeof train.observedAt === 'number' && train.observedAt > 0
}

export function defaultMergeTrainKey(snapshot: AutoEvolveCenterSnapshot): string | null {
  return mergeTrainGroups(snapshot)[0]?.key ?? null
}
