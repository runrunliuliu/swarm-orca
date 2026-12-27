import type {
  PoolRuntimeSnapshot,
  PoolWindowObservation,
  QuotaRoutingPoolStatus
} from '../../../../shared/agent-quota-routing-types'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import { QuotaChip } from './QuotaChip'
import {
  formatCostSource,
  formatRemainingDuration,
  formatWindowLabel,
  isPoolCoolingDown,
  liveWindowUsedPercent,
  quotaLevel,
  type QuotaLevel
} from './pool-quota-format'

const QUOTA_INDICATOR_CLASS: Record<QuotaLevel, string> = {
  normal: 'bg-status-success',
  warning: 'bg-status-warning',
  danger: 'bg-destructive'
}

function QuotaBar({ used, label }: { used: number; label: string }): React.JSX.Element {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(used)}
      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
    >
      <div
        className={cn('h-full rounded-full', QUOTA_INDICATOR_CLASS[quotaLevel(used)])}
        style={{ width: `${Math.min(100, Math.max(0, used))}%` }}
      />
    </div>
  )
}

function usedLabel(used: number): string {
  return translate('auto.components.quota-routing.PoolCard.budgetUsed', '{{value0}}% used', {
    value0: Math.round(used)
  })
}

function WindowBar({
  window,
  now
}: {
  window: PoolWindowObservation
  now: number
}): React.JSX.Element {
  const used = liveWindowUsedPercent(window, now)
  const label = formatWindowLabel(window.windowMinutes)
  return (
    <div
      className="grid grid-cols-[4.5rem_1fr_8rem] items-center gap-2 text-[11px]"
      data-testid="quota-window"
    >
      <span className="text-muted-foreground">{label}</span>
      {used === null ? (
        <span className="text-muted-foreground">
          {translate('auto.components.quota-routing.PoolCard.windowUnknown', 'Not reported')}
        </span>
      ) : (
        <QuotaBar used={used} label={label} />
      )}
      <span className="text-right text-muted-foreground">
        {used === null ? '' : usedLabel(used)}
        {window.resetsAt != null && window.resetsAt > now
          ? ` · ${translate(
              'auto.components.quota-routing.PoolCard.resetsIn',
              'resets in {{value0}}',
              {
                value0: formatRemainingDuration(window.resetsAt - now)
              }
            )}`
          : ''}
      </span>
    </div>
  )
}

export function CooldownBanner({
  snapshot,
  now
}: {
  snapshot: PoolRuntimeSnapshot
  now: number
}): React.JSX.Element | null {
  if (!isPoolCoolingDown(snapshot, now) || snapshot.cooldownUntil === null) {
    return null
  }
  const remaining = formatRemainingDuration(snapshot.cooldownUntil - now)
  return (
    <div className="rounded-md border border-status-warning-border bg-status-warning-background px-2.5 py-1.5 text-[11px] text-status-warning">
      {translate(
        'auto.components.quota-routing.PoolCard.coolingDownBanner',
        'Cooling down · {{value0}} left',
        { value0: remaining }
      )}
      {snapshot.cooldownReason ? ` (${snapshot.cooldownReason})` : ''}
    </div>
  )
}

/** Auto-evolve admission verdict (issue #596): surfaces why the pool is held —
 *  manual activity/cooldown under `hold`, or a quota gate — so the per-pool
 *  parallel toggle has visible before/after state. */
export function AdmissionBanner({
  snapshot
}: {
  snapshot: PoolRuntimeSnapshot
}): React.JSX.Element | null {
  const admission = snapshot.admission
  if (admission?.status !== 'held') {
    return null
  }
  return (
    <div
      className="rounded-md border border-status-warning-border bg-status-warning-background px-2.5 py-1.5 text-[11px] text-status-warning"
      data-testid="admission-hold"
    >
      {translate(
        'auto.components.quota-routing.PoolCard.admissionHeldBanner',
        'Auto admission held · {{value0}}',
        { value0: admission.reason }
      )}
    </div>
  )
}

export function PoolQuotaSection({
  pool,
  now
}: {
  pool: QuotaRoutingPoolStatus
  now: number
}): React.JSX.Element {
  const { config, snapshot } = pool
  if (config.kind === 'window' && snapshot.source === 'live_quota') {
    const hasWindow = snapshot.primaryWindow !== null || snapshot.secondaryWindow !== null
    return (
      <div className="space-y-1.5" data-testid="pool-quota-live">
        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
          <span>{translate('auto.components.quota-routing.PoolCard.liveQuota', 'Live quota')}</span>
          {snapshot.isStale ? (
            <QuotaChip tone="warning">
              {translate('auto.components.quota-routing.PoolCard.stale', 'Stale')}
            </QuotaChip>
          ) : null}
        </div>
        {snapshot.quotaError ? (
          <p className="text-[11px] text-muted-foreground">{snapshot.quotaError}</p>
        ) : null}
        {hasWindow ? (
          <>
            {snapshot.primaryWindow ? (
              <WindowBar window={snapshot.primaryWindow} now={now} />
            ) : null}
            {snapshot.secondaryWindow ? (
              <WindowBar window={snapshot.secondaryWindow} now={now} />
            ) : null}
          </>
        ) : (
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.quota-routing.PoolCard.windowsUnknown',
              'No quota window reported yet.'
            )}
          </p>
        )}
      </div>
    )
  }

  if (snapshot.source === 'local_budget') {
    const used = snapshot.localBudgetUsedPercent
    const costSource = formatCostSource(snapshot.localBudgetCostSource)
    const budgetLabel = translate(
      'auto.components.quota-routing.PoolCard.localBudget',
      'Local budget'
    )
    return (
      <div className="space-y-1.5" data-testid="pool-quota-budget">
        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
          <span>{costSource ? `${budgetLabel} · ${costSource}` : budgetLabel}</span>
          {used !== null ? (
            <span className={used >= 100 ? 'text-destructive' : undefined}>
              {used >= 100
                ? translate(
                    'auto.components.quota-routing.PoolCard.budgetOverrun',
                    '{{value0}}% · over budget',
                    { value0: Math.round(used) }
                  )
                : usedLabel(used)}
            </span>
          ) : null}
        </div>
        {used === null ? (
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.quota-routing.PoolCard.budgetUnknown',
              'No budget usage recorded yet.'
            )}
          </p>
        ) : (
          <QuotaBar used={used} label={budgetLabel} />
        )}
      </div>
    )
  }

  return (
    <div
      className="space-y-1 text-[11px] text-muted-foreground"
      data-testid="pool-quota-unobserved"
    >
      <p>
        {snapshot.quotaError ??
          (snapshot.source === 'cooldown_only'
            ? translate(
                'auto.components.quota-routing.PoolCard.cooldownOnly',
                'Cooldown-only pool · no live quota API'
              )
            : translate(
                'auto.components.quota-routing.PoolCard.quotaUnknown',
                'Quota unknown · no observation yet'
              ))}
      </p>
      <p>
        {translate(
          'auto.components.quota-routing.PoolCard.recentErrors',
          '{{value0}} recent errors',
          { value0: snapshot.recentErrorCount }
        )}
      </p>
    </div>
  )
}
