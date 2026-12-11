import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, Route, X } from 'lucide-react'
import type {
  PoolRuntimeSnapshot,
  QuotaPoolConfig,
  QuotaRoutingStatus
} from '../../../../shared/agent-quota-routing-types'
import { useAppStore } from '@/store'
import { hasVisibleOverlay } from '@/lib/visible-overlay'
import { isPairedWebClientWindow } from '@/lib/desktop-window-chrome'
import { translate } from '@/i18n/i18n'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

function formatRemainingCooldown(cooldownUntil: number, now: number): string {
  const sec = Math.max(1, Math.ceil((cooldownUntil - now) / 1000))
  if (sec < 60) {
    return `${sec}s`
  }
  const min = Math.ceil(sec / 60)
  return `${min}m`
}

function formatCooldownDuration(durationSec: number): string {
  if (durationSec < 60) {
    return `${durationSec}s`
  }
  const min = Math.ceil(durationSec / 60)
  return `${min}m`
}

function PoolStatusLine({
  snapshot,
  maxConcurrency,
  now
}: {
  snapshot: PoolRuntimeSnapshot
  maxConcurrency: number
  now: number
}): React.JSX.Element {
  const coolingDown = snapshot.cooldownUntil !== null && snapshot.cooldownUntil > now
  return (
    <div className="text-[11px] text-muted-foreground">
      {translate(
        'auto.components.quota-routing.QuotaRoutingPage.poolSourceInFlight',
        'Source {{value0}} · {{value1}}/{{value2}} launches in flight',
        { value0: snapshot.source, value1: snapshot.activeInFlight, value2: maxConcurrency }
      )}
      {coolingDown && snapshot.cooldownUntil !== null ? (
        <span className="text-status-warning">
          {' · '}
          {translate(
            'auto.components.quota-routing.QuotaRoutingPage.poolCoolingDown',
            'cooling down, {{value0}} left',
            { value0: formatRemainingCooldown(snapshot.cooldownUntil, now) }
          )}
          {snapshot.cooldownReason
            ? translate(
                'auto.components.quota-routing.QuotaRoutingPage.poolCooldownReason',
                ' ({{value0}})',
                { value0: snapshot.cooldownReason }
              )
            : ''}
        </span>
      ) : null}
    </div>
  )
}

function PoolRow({
  pool,
  now,
  busy,
  onClearCooldown,
  onSetCooldown
}: {
  pool: { config: QuotaPoolConfig; snapshot: PoolRuntimeSnapshot }
  now: number
  busy: boolean
  onClearCooldown: (poolId: string) => void
  onSetCooldown: (poolId: string) => void
}): React.JSX.Element {
  const { config, snapshot } = pool
  const coolingDown = snapshot.cooldownUntil !== null && snapshot.cooldownUntil > now
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2">
      <div className="min-w-0 space-y-0.5">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium text-foreground">{config.label}</span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {config.costTier}
          </span>
        </div>
        <PoolStatusLine snapshot={snapshot} maxConcurrency={config.maxConcurrency} now={now} />
      </div>
      {coolingDown ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => onClearCooldown(config.poolId)}
              className="h-7 shrink-0"
            >
              {translate(
                'auto.components.quota-routing.QuotaRoutingPage.clearCooldown',
                'Clear cooldown'
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="left" sideOffset={6}>
            {translate(
              'auto.components.quota-routing.QuotaRoutingPage.clearCooldownTooltip',
              'Let this pool accept launches again immediately.'
            )}
          </TooltipContent>
        </Tooltip>
      ) : (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onSetCooldown(config.poolId)}
              className="h-7 shrink-0"
            >
              {translate('auto.components.quota-routing.QuotaRoutingPage.cooldown', 'Cool down')}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="left" sideOffset={6}>
            {translate(
              'auto.components.quota-routing.QuotaRoutingPage.cooldownTooltip',
              'Pause new launches on this pool for {{value0}}. Rate-limit signals can extend it.',
              { value0: formatCooldownDuration(config.defaultCooldownSec) }
            )}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}

function QuotaRoutingBody(): React.JSX.Element {
  const [status, setStatus] = useState<QuotaRoutingStatus | null>(null)
  const [observedAt, setObservedAt] = useState<number>(0)
  const [busyPoolId, setBusyPoolId] = useState<string | null>(null)
  const [reloading, setReloading] = useState(false)

  const refreshStatus = useCallback(async () => {
    const api = window.api?.quotaRouting
    if (!api) {
      return
    }
    try {
      const next = await api.getStatus()
      setStatus(next)
      setObservedAt(Date.now())
    } catch {
      // Fail-open: keep the last known status if the bridge is unavailable.
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  const handleReload = useCallback(async () => {
    const api = window.api?.quotaRouting
    if (!api) {
      return
    }
    setReloading(true)
    try {
      const next = await api.reloadConfig()
      setStatus(next)
      setObservedAt(Date.now())
    } finally {
      setReloading(false)
    }
  }, [])

  const handleClearCooldown = useCallback(
    async (poolId: string) => {
      const api = window.api?.quotaRouting
      if (!api) {
        return
      }
      setBusyPoolId(poolId)
      try {
        await api.clearPoolCooldown(poolId)
        await refreshStatus()
      } finally {
        setBusyPoolId(null)
      }
    },
    [refreshStatus]
  )

  const handleSetCooldown = useCallback(
    async (poolId: string) => {
      const api = window.api?.quotaRouting
      if (!api) {
        return
      }
      setBusyPoolId(poolId)
      try {
        await api.setPoolCooldown(poolId, undefined, 'manual')
        await refreshStatus()
      } finally {
        setBusyPoolId(null)
      }
    },
    [refreshStatus]
  )

  if (isPairedWebClientWindow() || !window.api?.quotaRouting) {
    return (
      <p className="text-sm text-muted-foreground">
        {translate(
          'auto.components.quota-routing.QuotaRoutingPage.desktopOnly',
          'Quota routing is only available in the Orca desktop app.'
        )}
      </p>
    )
  }

  const now = observedAt

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {translate(
          'auto.components.quota-routing.QuotaRoutingPage.description',
          'Advisory pool-aware agent recommendations based on cached quota snapshots, in-flight launches, and cooldowns. Orca shows the suggestion but never blocks or reroutes a launch on its own.'
        )}
      </p>

      <section className="space-y-3" data-testid="quota-routing-panel">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            {status ? (
              <>
                <p className="text-sm font-medium text-foreground">
                  {status.configLoaded
                    ? translate(
                        'auto.components.quota-routing.QuotaRoutingPage.configLoaded',
                        '{{value0}} pools · {{value1}} candidates configured',
                        { value0: status.poolCount, value1: status.candidateCount }
                      )
                    : status.configError
                      ? translate(
                          'auto.components.quota-routing.QuotaRoutingPage.configInvalid',
                          'Routing config is invalid'
                        )
                      : translate(
                          'auto.components.quota-routing.QuotaRoutingPage.configMissing',
                          'No routing config found — advisory routing is off'
                        )}
                </p>
                <p className="text-xs text-muted-foreground">
                  {status.configLoaded
                    ? translate(
                        'auto.components.quota-routing.QuotaRoutingPage.configLoadedHint',
                        'Pools below are live: cooldowns and in-flight counts update as agents run.'
                      )
                    : status.configError
                      ? translate(
                          'auto.components.quota-routing.QuotaRoutingPage.configInvalidHint',
                          'Fix the file below, then reload to pick up the changes.'
                        )
                      : translate(
                          'auto.components.quota-routing.QuotaRoutingPage.configMissingHint',
                          'Create agent-quota-routing.json in the Orca user data directory to enable pool-aware suggestions.'
                        )}
                </p>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                {translate(
                  'auto.components.quota-routing.QuotaRoutingPage.loading',
                  'Loading routing status…'
                )}
              </p>
            )}
          </div>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleReload()}
                disabled={reloading}
                className="h-7 shrink-0"
              >
                <RefreshCw className="size-3" />
                {translate('auto.components.quota-routing.QuotaRoutingPage.reload', 'Reload')}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="left" sideOffset={6}>
              {translate(
                'auto.components.quota-routing.QuotaRoutingPage.reloadTooltip',
                'Re-read agent-quota-routing.json and refresh pool status.'
              )}
            </TooltipContent>
          </Tooltip>
        </div>

        {status?.configPath ? (
          <code className="block max-w-full truncate rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
            {status.configPath}
          </code>
        ) : null}
        {status?.configError ? (
          <p className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {status.configError}
          </p>
        ) : null}

        {status && status.pools.length > 0 ? (
          <div className="divide-y divide-border rounded border border-border bg-background">
            {status.pools.map((pool) => (
              <PoolRow
                key={pool.config.poolId}
                pool={pool}
                now={now}
                busy={busyPoolId === pool.config.poolId}
                onClearCooldown={(poolId) => void handleClearCooldown(poolId)}
                onSetCooldown={(poolId) => void handleSetCooldown(poolId)}
              />
            ))}
          </div>
        ) : null}
        {status?.configLoaded && status.pools.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {translate(
              'auto.components.quota-routing.QuotaRoutingPage.noPools',
              'The config loaded but defines no pools.'
            )}
          </p>
        ) : null}
      </section>
    </div>
  )
}

/**
 * Top-level Quota Routing page. The advisory routing status used to live inside Settings →
 * Agents; this shell gives it its own header and scroll area like StatsPage.
 */
export default function QuotaRoutingPage(): React.JSX.Element {
  const closeQuotaRoutingPage = useAppStore((s) => s.closeQuotaRoutingPage)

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
        <div className="mx-auto flex w-full max-w-4xl items-center gap-2 px-8 py-3">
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
          <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">
            {translate('auto.components.quota-routing.QuotaRoutingPage.title', 'Quota Routing')}
          </h1>
        </div>
      </header>
      <section className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-8 py-6">
          <QuotaRoutingBody />
        </div>
      </section>
    </main>
  )
}
