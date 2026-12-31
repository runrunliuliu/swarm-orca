import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ComputeActionParams, ComputeInvokeMethod } from '../../../../shared/compute-types'
import {
  loadComputeSnapshot,
  type ComputeInvoke,
  type ComputePanelData,
  type ComputePanelSnapshot
} from './compute-panel-model'

const POLL_INTERVAL_MS = 10_000

/**
 * Panel data hook: one snapshot round per tick while the panel is visible.
 * `invoke` results are envelope objects; action helpers return the raw
 * envelope so callers can surface `error.code` (e.g. AUTH_REQUIRED) inline.
 */
export function useComputePanel(isVisible: boolean): ComputePanelData & {
  refresh: () => Promise<void>
  invoke: ComputeInvoke | null
  snapshot: ComputePanelSnapshot | null
} {
  const [snapshot, setSnapshot] = useState<ComputePanelSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const computeApi = window.api?.compute
  // Why: a fresh closure per render would retrigger every consumer effect on
  // each poll; the preload API object is installed once and stable.
  const invoke = useMemo<ComputeInvoke | null>(
    () =>
      computeApi
        ? (method: ComputeInvokeMethod, params?: ComputeActionParams) =>
            computeApi.invoke(method, params)
        : null,
    [computeApi]
  )

  const refresh = useCallback(async () => {
    if (!invoke) {
      setLoading(false)
      setError('compute API unavailable')
      return
    }
    try {
      const next = await loadComputeSnapshot(invoke)
      setSnapshot(next)
      setError(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }, [invoke])

  useEffect(() => {
    if (!isVisible) {
      return
    }
    void refresh()
    const timer = setInterval(() => void refresh(), POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [isVisible, refresh])

  return { snapshot, loading, error, refresh, invoke }
}
