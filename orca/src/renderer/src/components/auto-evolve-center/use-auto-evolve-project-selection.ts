import { useEffect, useMemo, useRef, useState } from 'react'
import type { AutoEvolveCenterSnapshot } from '../../../../shared/auto-evolve-center-types'
import type { RequestedDecisionTarget } from './DecisionStream'
import { centerAttention, type CenterAttention } from './auto-evolve-attention-model'
import {
  AUTO_EVOLVE_ALL_PROJECTS,
  autoEvolveDeepLinkProjectSelection,
  autoEvolveProjectSummaries,
  filterAutoEvolveCenterSnapshot,
  initialAutoEvolveProjectSelection,
  type AutoEvolveProjectSummary
} from './auto-evolve-project-filter'

/**
 * Multi-project filter state for the center page (#768): the project list,
 * the current selection, the filtered snapshot projection and the attention
 * summary recomputed inside that scope. Deep links (decision request, goals
 * focus, activity stop) arriving after mount move the selection to the
 * project that owns the target.
 */
export function useAutoEvolveProjectSelection({
  snapshot,
  now,
  baseAttention,
  goalsFocusRepoId,
  activityStopRepo,
  requestedDecision
}: {
  snapshot: AutoEvolveCenterSnapshot
  now: number
  /** Unfiltered attention from the model; reused only for the all-projects scope. */
  baseAttention: CenterAttention | null
  goalsFocusRepoId?: string
  activityStopRepo?: string | null
  requestedDecision?: RequestedDecisionTarget | null
}): {
  projects: AutoEvolveProjectSummary[]
  selectedProjectKey: string
  selectedProject: AutoEvolveProjectSummary | null
  setSelectedProjectKey: (key: string) => void
  filteredSnapshot: AutoEvolveCenterSnapshot
  attention: CenterAttention
  showProjectBadges: boolean
} {
  const projects = useMemo(() => autoEvolveProjectSummaries(snapshot, now), [snapshot, now])
  const [selectedProjectKey, setSelectedProjectKey] = useState(() =>
    initialAutoEvolveProjectSelection(snapshot, {
      goalsRepoId: goalsFocusRepoId,
      activityStopRepo: activityStopRepo ?? undefined,
      decisionKey: requestedDecision?.key
    })
  )
  const appliedDecisionNonceRef = useRef<number | null>(null)
  const appliedGoalsRepoRef = useRef<string | null>(null)
  const appliedStopRepoRef = useRef<string | null>(null)
  const filteredSnapshot = useMemo(
    () => filterAutoEvolveCenterSnapshot(snapshot, selectedProjectKey),
    [snapshot, selectedProjectKey]
  )
  const selectedProject =
    selectedProjectKey === AUTO_EVOLVE_ALL_PROJECTS
      ? null
      : (projects.find((project) => project.key === selectedProjectKey) ?? null)
  // The shared attention summary (#392) must be recomputed from the filtered
  // snapshot: tab counts, the strip and every view agree on the same scope.
  const attention = useMemo(
    () =>
      selectedProjectKey === AUTO_EVOLVE_ALL_PROJECTS
        ? (baseAttention ?? centerAttention(filteredSnapshot, now))
        : centerAttention(filteredSnapshot, now),
    [baseAttention, filteredSnapshot, now, selectedProjectKey]
  )
  const showProjectBadges = selectedProjectKey === AUTO_EVOLVE_ALL_PROJECTS && projects.length > 1

  useEffect(() => {
    if (!requestedDecision || appliedDecisionNonceRef.current === requestedDecision.nonce) {
      return
    }
    const selection = autoEvolveDeepLinkProjectSelection(snapshot, {
      decisionKey: requestedDecision.key
    })
    if (!selection) {
      return
    }
    appliedDecisionNonceRef.current = requestedDecision.nonce
    if (selection !== selectedProjectKey) {
      setSelectedProjectKey(selection)
    }
  }, [requestedDecision, selectedProjectKey, snapshot])

  // Deep links that arrive after mount (goals focus, activity stop) must also
  // move the project filter off a conflicting single-project selection.
  useEffect(() => {
    const goalsRepo = goalsFocusRepoId ?? null
    const stopRepo = activityStopRepo ?? null
    const goalsChanged = goalsRepo !== null && appliedGoalsRepoRef.current !== goalsRepo
    const stopChanged = stopRepo !== null && appliedStopRepoRef.current !== stopRepo
    if (goalsChanged) {
      appliedGoalsRepoRef.current = goalsRepo
    }
    if (stopChanged) {
      appliedStopRepoRef.current = stopRepo
    }
    if (!goalsChanged && !stopChanged) {
      return
    }
    const selection = autoEvolveDeepLinkProjectSelection(snapshot, {
      goalsRepoId: goalsChanged ? (goalsRepo ?? undefined) : undefined,
      activityStopRepo: stopChanged ? (stopRepo ?? undefined) : undefined
    })
    if (selection && selection !== selectedProjectKey) {
      setSelectedProjectKey(selection)
    }
  }, [activityStopRepo, goalsFocusRepoId, selectedProjectKey, snapshot])

  useEffect(() => {
    if (
      selectedProjectKey !== AUTO_EVOLVE_ALL_PROJECTS &&
      !projects.some((project) => project.key === selectedProjectKey)
    ) {
      setSelectedProjectKey(AUTO_EVOLVE_ALL_PROJECTS)
    }
  }, [projects, selectedProjectKey])

  return {
    projects,
    selectedProjectKey,
    selectedProject,
    setSelectedProjectKey,
    filteredSnapshot,
    attention,
    showProjectBadges
  }
}
