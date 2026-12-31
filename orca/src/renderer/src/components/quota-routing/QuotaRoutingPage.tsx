import { useCallback, useEffect, useMemo, useState } from 'react'
import { Route, X } from 'lucide-react'
import type {
  PoolManualActivityPolicy,
  QuotaRoutingStatus,
  RoutingDecisionSnapshot,
  TaskTier
} from '../../../../shared/agent-quota-routing-types'
import { useAppStore } from '@/store'
import { hasVisibleOverlay } from '@/lib/visible-overlay'
import { isPairedWebClientWindow } from '@/lib/desktop-window-chrome'
import { translate } from '@/i18n/i18n'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { LiveRoutingPreview } from './LiveRoutingPreview'
import { PoolCard } from './PoolCard'
import { PoolOverviewBar } from './PoolOverviewBar'
import { ReloadRoutingButton } from './ReloadRoutingButton'
import { RoutingConfigNotice } from './RoutingConfigNotice'
import { isPoolCoolingDown, poolHealth, type PoolFilter } from './pool-quota-format'
import { useLiveDecision } from '@/hooks/useQuotaRoutingRecommendation'

type QuotaRoutingApi = NonNullable<NonNullable<Window['api']>['quotaRouting']>

function useRoutingStatus(api: QuotaRoutingApi | undefined): {
  status: QuotaRoutingStatus | null
  applyStatus: (status: QuotaRoutingStatus) => void
  refreshStatus: () => Promise<void>
} {
  const [status, applyStatus] = useState<QuotaRoutingStatus | null>(null)

  const refreshStatus = useCallback(async () => {
    if (!api) {
      return
    }
    try {
      applyStatus(await api.getStatus())
    } catch {
      // Fail-open: keep the last known status if the bridge is unavailable.
    }
  }, [api, applyStatus])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  return { status, applyStatus, refreshStatus }
}

function useRoutingDecision(
  api: QuotaRoutingApi | undefined,
  taskTier: TaskTier,
  reloadToken: number
): {
  decision: RoutingDecisionSnapshot | null
  loading: boolean
  now: number
  refreshing: boolean
} {
  const [decision, setDecision] = useState<RoutingDecisionSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    if (!api) {
      return
    }
    let cancelled = false
    setLoading(true)
    api
      .recommend({ taskTier, mode: 'advisory' })
      .then((next) => {
        if (!cancelled) {
          setDecision(next)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDecision(null)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [api, taskTier, reloadToken, refresh])

  const {
    decision: live,
    now,
    refreshing
  } = useLiveDecision({
    decision,
    loading,
    refresh: useCallback(() => setRefresh((value) => value + 1), [])
  })
  return { decision: live, loading, now, refreshing }
}

function usePoolActions(
  api: QuotaRoutingApi | undefined,
  applyStatus: (status: QuotaRoutingStatus) => void,
  refreshStatus: () => Promise<void>,
  onMutated: () => void
): {
  busyPoolId: string | null
  reload: () => Promise<boolean>
  clearCooldown: (poolId: string) => Promise<void>
  setCooldown: (poolId: string) => Promise<void>
  setManualActivityPolicy: (poolId: string, policy: PoolManualActivityPolicy) => Promise<void>
  setOffPeakOnly: (poolId: string, onlyDuringOffPeak: boolean) => Promise<void>
} {
  const [busyPoolId, setBusyPoolId] = useState<string | null>(null)

  const runPoolAction = useCallback(
    async (poolId: string, action: (poolId: string) => Promise<unknown>) => {
      setBusyPoolId(poolId)
      try {
        await action(poolId)
        await refreshStatus()
        onMutated()
      } catch {
        // Advisory UI stays fail-open when the routing IPC fails.
      } finally {
        setBusyPoolId(null)
      }
    },
    [refreshStatus, onMutated]
  )

  return {
    busyPoolId,
    reload: useCallback(async () => {
      if (!api) {
        return false
      }
      const next = await api.reloadConfig()
      applyStatus(next)
      onMutated()
      return next.configLoaded && !next.configError
    }, [api, applyStatus, onMutated]),
    clearCooldown: useCallback(
      (poolId) =>
        api ? runPoolAction(poolId, (id) => api.clearPoolCooldown(id)) : Promise.resolve(),
      [api, runPoolAction]
    ),
    setCooldown: useCallback(
      (poolId) =>
        api
          ? runPoolAction(poolId, (id) => api.setPoolCooldown(id, undefined, 'manual'))
          : Promise.resolve(),
      [api, runPoolAction]
    ),
    setManualActivityPolicy: useCallback(
      (poolId, policy) =>
        api
          ? runPoolAction(poolId, (id) => api.setPoolManualActivityPolicy(id, policy))
          : Promise.resolve(),
      [api, runPoolAction]
    ),
    setOffPeakOnly: useCallback(
      (poolId, onlyDuringOffPeak) =>
        api
          ? runPoolAction(poolId, (id) => api.setPoolOffPeakOnly(id, onlyDuringOffPeak))
          : Promise.resolve(),
      [api, runPoolAction]
    )
  }
}

function usePoolList(
  status: QuotaRoutingStatus | null,
  filter: PoolFilter,
  now: number
): {
  candidates: NonNullable<QuotaRoutingStatus['candidates']>
  coolingCount: number
  visiblePools: QuotaRoutingStatus['pools']
} {
  const candidates = status?.candidates ?? []
  const coolingCount = (status?.pools ?? []).filter((pool) =>
    isPoolCoolingDown(pool.snapshot, now)
  ).length
  const visiblePools = useMemo(() => {
    const pools = status?.pools ?? []
    if (filter === 'cooling') {
      return pools.filter((pool) => isPoolCoolingDown(pool.snapshot, now))
    }
    if (filter === 'healthy') {
      return pools.filter((pool) => poolHealth(pool, now) === 'healthy')
    }
    return pools
  }, [status, filter, now])
  return { candidates, coolingCount, visiblePools }
}

function PageBody({
  status,
  now,
  decision,
  decisionLoading,
  taskTier,
  onTaskTierChange,
  filter,
  onFilterChange,
  actions
}: {
  status: QuotaRoutingStatus | null
  now: number
  decision: RoutingDecisionSnapshot | null
  decisionLoading: boolean
  taskTier: TaskTier
  onTaskTierChange: (tier: TaskTier) => void
  filter: PoolFilter
  onFilterChange: (filter: PoolFilter) => void
  actions: ReturnType<typeof usePoolActions>
}): React.JSX.Element {
  const { candidates, coolingCount, visiblePools } = usePoolList(status, filter, now)
  const loaded = status?.configLoaded === true

  return (
    <div className="space-y-4">
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.quota-routing.QuotaRoutingPage.description',
          'Advisory only: Orca ranks pools and agents from cached quota snapshots, in-flight launches and cooldowns, but never blocks or reroutes a launch on its own.'
        )}
      </p>
      {status ? null : (
        <p className="text-sm text-muted-foreground">
          {translate(
            'auto.components.quota-routing.QuotaRoutingPage.loading',
            'Loading routing status…'
          )}
        </p>
      )}
      {loaded ? (
        <LiveRoutingPreview
          now={now}
          decision={decision}
          loading={decisionLoading}
          taskTier={taskTier}
          onTaskTierChange={onTaskTierChange}
        />
      ) : null}

      {status?.configError ? (
        <p className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          {status.configError}
        </p>
      ) : null}

      {loaded ? (
        <>
          <PoolOverviewBar
            status={status}
            coolingCount={coolingCount}
            filter={filter}
            onFilterChange={onFilterChange}
            now={now}
          />
          {visiblePools.length > 0 ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {visiblePools.map((pool) => (
                <PoolCard
                  key={pool.config.poolId}
                  pool={pool}
                  agents={candidates.filter((c) => c.poolId === pool.config.poolId)}
                  rankedCandidates={decision?.rankedCandidates ?? []}
                  recommendedId={decision?.selectedCandidateId ?? null}
                  activeTier={taskTier}
                  now={now}
                  busy={actions.busyPoolId === pool.config.poolId}
                  onClearCooldown={(poolId) => void actions.clearCooldown(poolId)}
                  onSetCooldown={(poolId) => void actions.setCooldown(poolId)}
                  onSetManualActivityPolicy={(poolId, policy) =>
                    void actions.setManualActivityPolicy(poolId, policy)
                  }
                  onSetOffPeakOnly={(poolId, onlyDuringOffPeak) =>
                    void actions.setOffPeakOnly(poolId, onlyDuringOffPeak)
                  }
                />
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              {status.pools.length === 0
                ? translate(
                    'auto.components.quota-routing.QuotaRoutingPage.noPools',
                    'The config loaded but defines no pools.'
                  )
                : translate(
                    'auto.components.quota-routing.QuotaRoutingPage.noPoolsMatchFilter',
                    'No pools match this filter.'
                  )}
            </p>
          )}
        </>
      ) : null}
    </div>
  )
}

/**
 * Top-level Quota Routing page. The advisory routing status used to live inside Settings →
 * Agents; this shell gives it its own header and scroll area like StatsPage.
 */
export default function QuotaRoutingPage(): React.JSX.Element {
  const closeQuotaRoutingPage = useAppStore((s) => s.closeQuotaRoutingPage)
  const api = isPairedWebClientWindow() ? undefined : window.api?.quotaRouting
  const { status, applyStatus, refreshStatus } = useRoutingStatus(api)
  const [taskTier, setTaskTier] = useState<TaskTier>('standard')
  const [reloadToken, setReloadToken] = useState(0)
  const [reloadError, setReloadError] = useState<string | null>(null)
  const [filter, setFilter] = useState<PoolFilter>('all')
  const refreshDecision = useCallback(() => setReloadToken((token) => token + 1), [])
  const actions = usePoolActions(api, applyStatus, refreshStatus, refreshDecision)
  const { decision, now, refreshing } = useRoutingDecision(api, taskTier, reloadToken)

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') {
        return
      }
      // Why: menus and dialogs own Escape before page-level navigation.
      if (hasVisibleOverlay()) {
        return
      }
      const target = event.target
      if (
        target instanceof HTMLElement &&
        target.matches('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
      ) {
        return
      }
      event.preventDefault()
      closeQuotaRoutingPage()
    }

    // Why: tooltips can consume Escape before bubble listeners see it.
    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [closeQuotaRoutingPage])

  return (
    <main className="flex min-h-0 flex-1 flex-col bg-background">
      <header className="shrink-0 border-b border-border">
        <div className="mx-auto flex w-full max-w-5xl items-center gap-2 px-8 py-3">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 shrink-0"
                onClick={closeQuotaRoutingPage}
                aria-label={translate(
                  'auto.components.quota-routing.QuotaRoutingPage.close',
                  'Close Quota Routing'
                )}
              >
                <X className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              {translate(
                'auto.components.quota-routing.QuotaRoutingPage.closeTooltip',
                'Close · Esc'
              )}
            </TooltipContent>
          </Tooltip>
          <div className="mx-1 h-5 w-px bg-border/50" aria-hidden />
          <Route className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="shrink-0 text-sm font-semibold">
            {translate('auto.components.quota-routing.QuotaRoutingPage.title', 'Quota Routing')}
          </h1>
          <div className="flex min-w-0 flex-1 justify-end">
            <RoutingConfigNotice status={status} />
          </div>
          {api ? <ReloadRoutingButton reload={actions.reload} onError={setReloadError} /> : null}
        </div>
      </header>
      <section className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl px-8 py-6" data-testid="quota-routing-panel">
          {reloadError ? (
            <p role="alert" className="mb-4 text-xs break-words text-destructive">
              {reloadError}
            </p>
          ) : null}
          {api ? (
            <PageBody
              status={status}
              now={now}
              decision={decision}
              decisionLoading={refreshing}
              taskTier={taskTier}
              onTaskTierChange={setTaskTier}
              filter={filter}
              onFilterChange={setFilter}
              actions={actions}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              {translate(
                'auto.components.quota-routing.QuotaRoutingPage.desktopOnly',
                'Quota routing is only available in the Orca desktop app.'
              )}
            </p>
          )}
        </div>
      </section>
    </main>
  )
}
