import { useEffect, useMemo, useState } from 'react'
import { CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX } from '../../../../shared/agent-custom-models-config'
import type { QuotaRoutingStatus } from '../../../../shared/agent-quota-routing-types'
import {
  reviewerRoutingSelection,
  type ReviewerRoutingSelection
} from './discovery-config-model'

/** Reviewer selector options mirrored from the executing host's quota-routing
 *  config (#345). The status is read once per mount; a missing or failed read
 *  leaves the launch-spec agent set with agent-default-only models. CodeBuddy
 *  local model ids are fetched only when a heavy-tier CodeBuddy candidate
 *  needs the `custom-local:` prefix decision, same as the delivery picker. */
export function useAutoEvolveReviewerOptions(): ReviewerRoutingSelection {
  const [status, setStatus] = useState<QuotaRoutingStatus | null>(null)
  const [codebuddyLocalModelIds, setCodebuddyLocalModelIds] = useState<ReadonlySet<string>>()

  useEffect(() => {
    let cancelled = false
    const quotaRouting = window.api?.quotaRouting
    if (!quotaRouting?.getStatus) {
      return
    }
    void quotaRouting
      .getStatus()
      .then(async (next) => {
        if (cancelled) {
          return
        }
        setStatus(next)
        const needsLocalIds = (next.candidates ?? []).some(
          (candidate) =>
            candidate.agent === 'codebuddy' &&
            candidate.enabled &&
            candidate.allowedTaskTiers.includes('heavy') &&
            !(candidate.modelId ?? candidate.profile)
              .trim()
              .startsWith(CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX)
        )
        if (!needsLocalIds) {
          return
        }
        try {
          const read = await window.api?.preflight?.readAgentModelConfig?.({
            agent: 'codebuddy'
          })
          if (!cancelled && read?.ok) {
            setCodebuddyLocalModelIds(new Set(read.models.map((model) => model.id)))
          }
        } catch {
          // Unprefixed ids pass through as native models — the delivery picker's fallback.
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatus(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  return useMemo(
    () => reviewerRoutingSelection(status, codebuddyLocalModelIds),
    [status, codebuddyLocalModelIds]
  )
}
