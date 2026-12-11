import { useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { QuotaRoutingStatus } from '../../../../shared/agent-quota-routing-types'
import { Button } from '../ui/button'
import { SettingsSubsectionHeader } from './SettingsFormControls'
import { translate } from '@/i18n/i18n'

function formatRemainingCooldown(cooldownUntil: number, now: number): string {
  const sec = Math.max(1, Math.ceil((cooldownUntil - now) / 1000))
  if (sec < 60) {
    return `${sec}s`
  }
  const min = Math.ceil(sec / 60)
  return `${min}m`
}

export function AgentQuotaRoutingSection(): React.JSX.Element | null {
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
      // Fail-open in settings if the bridge is unavailable.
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

  if (!window.api?.quotaRouting) {
    return null
  }

  const now = observedAt

  return (
    <section className="space-y-3" data-testid="agent-quota-routing-section">
      <div className="flex items-start justify-between gap-3">
        <SettingsSubsectionHeader
          title={translate(
            'auto.components.settings.AgentQuotaRoutingSection.title',
            'Quota Routing (Advisory)'
          )}
          description={translate(
            'auto.components.settings.AgentQuotaRoutingSection.description',
            'Advisory pool-aware agent recommendations based on cached quotas, concurrency, and cooldowns.'
          )}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void handleReload()}
          disabled={reloading}
          className="h-7 shrink-0"
        >
          <RefreshCw className="size-3" />
          {translate('auto.components.settings.AgentQuotaRoutingSection.reload', 'Reload')}
        </Button>
      </div>

      {status ? (
        <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted-foreground">
              {status.configLoaded
                ? `${status.poolCount} pools · ${status.candidateCount} candidates`
                : status.configError
                  ? `Invalid config: ${status.configError}`
                  : 'No routing config found (advisory disabled)'}
            </span>
            {status.configPath ? (
              <code className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                {status.configPath}
              </code>
            ) : null}
          </div>

          {status.pools.length > 0 ? (
            <div className="divide-y divide-border rounded border border-border bg-background">
              {status.pools.map(({ config, snapshot }) => {
                const isCoolingDown =
                  snapshot.cooldownUntil !== null && snapshot.cooldownUntil > now
                const isBusy = busyPoolId === config.poolId
                return (
                  <div
                    key={config.poolId}
                    className="flex items-center justify-between gap-3 px-3 py-2"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-foreground">{config.label}</span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {config.costTier}
                        </span>
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {`${snapshot.source} · ${snapshot.activeInFlight}/${config.maxConcurrency} active`}
                        {isCoolingDown && snapshot.cooldownUntil !== null
                          ? ` · cooldown ${formatRemainingCooldown(snapshot.cooldownUntil, now)}`
                          : ''}
                      </div>
                    </div>
                    {isCoolingDown ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void handleClearCooldown(config.poolId)}
                        className="h-7 shrink-0"
                      >
                        {translate(
                          'auto.components.settings.AgentQuotaRoutingSection.clearCooldown',
                          'Clear cooldown'
                        )}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void handleSetCooldown(config.poolId)}
                        className="h-7 shrink-0"
                      >
                        {translate(
                          'auto.components.settings.AgentQuotaRoutingSection.cooldown',
                          'Cooldown'
                        )}
                      </Button>
                    )}
                  </div>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
