import type {
  AgentCandidateConfig,
  PoolManualActivityPolicy,
  QuotaCostTier,
  QuotaRoutingPoolStatus,
  RankedCandidate,
  TaskTier
} from '../../../../shared/agent-quota-routing-types'
import { isOffPeakDiscountActive } from '../../../../shared/agent-quota-ranker'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import { Button } from '../ui/button'
import { Switch } from '../ui/switch'
import { QuotaChip, type QuotaChipTone } from './QuotaChip'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { AdmissionBanner, CooldownBanner, PoolQuotaSection } from './PoolQuotaSection'
import {
  formatRemainingDuration,
  isPoolCoolingDown,
  poolHealth,
  type PoolHealth
} from './pool-quota-format'

const TASK_TIERS: readonly TaskTier[] = ['light', 'standard', 'heavy']

const COST_TIER_TONE: Record<QuotaCostTier, QuotaChipTone> = {
  free: 'success',
  subscription: 'neutral',
  credits: 'warning'
}

const HEALTH_DOT_CLASS: Record<PoolHealth, string> = {
  healthy: 'bg-status-success',
  warning: 'bg-status-warning',
  blocked: 'bg-destructive'
}

function TierBadges({
  tiers,
  activeTier
}: {
  tiers: TaskTier[]
  activeTier: TaskTier
}): React.JSX.Element {
  return (
    <span className="flex items-center gap-0.5">
      {TASK_TIERS.map((tier) => (
        <span
          key={tier}
          data-tier={tier}
          data-active={tier === activeTier}
          className={cn(
            'text-[10px]',
            tiers.includes(tier)
              ? tier === activeTier
                ? 'font-semibold text-foreground'
                : 'text-muted-foreground'
              : 'text-muted-foreground/30'
          )}
        >
          {tier[0].toUpperCase()}
        </span>
      ))}
    </span>
  )
}

function AgentStatus({
  candidate,
  ranked,
  recommendedId
}: {
  candidate: AgentCandidateConfig
  ranked: RankedCandidate | undefined
  recommendedId: string | null
}): React.JSX.Element {
  if (!candidate.enabled) {
    return (
      <span className="text-muted-foreground">
        {translate('auto.components.quota-routing.PoolCard.agentDisabled', 'Disabled')}
      </span>
    )
  }
  if (ranked && !ranked.eligible) {
    return <span className="text-status-warning">{ranked.summary}</span>
  }
  if (!ranked) {
    return <span className="text-muted-foreground">—</span>
  }
  if (recommendedId === candidate.candidateId) {
    return (
      <QuotaChip tone="success">
        {translate('auto.components.quota-routing.PoolCard.agentRecommended', 'Recommended')}
      </QuotaChip>
    )
  }
  return (
    <span className="text-muted-foreground">
      {translate('auto.components.quota-routing.PoolCard.agentReady', 'Ready')}
    </span>
  )
}

function AgentList({
  agents,
  rankedCandidates,
  recommendedId,
  activeTier
}: {
  agents: AgentCandidateConfig[]
  rankedCandidates: RankedCandidate[]
  recommendedId: string | null
  activeTier: TaskTier
}): React.JSX.Element {
  const rankedByCandidate = new Map(rankedCandidates.map((entry) => [entry.candidateId, entry]))
  return (
    <section className="border-t border-border pt-2.5">
      <p className="mb-1.5 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
        {translate('auto.components.quota-routing.PoolCard.agents', 'Agents ({{value0}})', {
          value0: agents.length
        })}
      </p>
      {agents.length > 0 ? (
        <ul className="space-y-1">
          {agents.map((candidate) => (
            <li
              key={candidate.candidateId}
              className="flex items-center justify-between gap-2"
              data-testid="pool-agent-row"
            >
              <span className="min-w-0 truncate font-mono text-[11px] text-foreground">
                {candidate.candidateId}
                {candidate.modelId ? (
                  <span className="text-muted-foreground"> · {candidate.modelId}</span>
                ) : null}
              </span>
              <span className="flex shrink-0 items-center gap-2 text-[11px]">
                <TierBadges tiers={candidate.allowedTaskTiers} activeTier={activeTier} />
                <AgentStatus
                  candidate={candidate}
                  ranked={rankedByCandidate.get(candidate.candidateId)}
                  recommendedId={recommendedId}
                />
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[11px] text-muted-foreground">
          {translate(
            'auto.components.quota-routing.PoolCard.noAgents',
            'No agents bound to this pool.'
          )}
        </p>
      )}
    </section>
  )
}

function CooldownButton({
  pool,
  busy,
  coolingDown,
  onClearCooldown,
  onSetCooldown
}: {
  pool: QuotaRoutingPoolStatus
  busy: boolean
  coolingDown: boolean
  onClearCooldown: (poolId: string) => void
  onSetCooldown: (poolId: string) => void
}): React.JSX.Element {
  const { config } = pool
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant={coolingDown ? 'outline' : 'ghost'}
          size="sm"
          disabled={busy}
          onClick={() =>
            coolingDown ? onClearCooldown(config.poolId) : onSetCooldown(config.poolId)
          }
          className="h-7 shrink-0"
        >
          {coolingDown
            ? translate(
                'auto.components.quota-routing.QuotaRoutingPage.clearCooldown',
                'Clear cooldown'
              )
            : translate('auto.components.quota-routing.QuotaRoutingPage.cooldown', 'Cool down')}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="left" sideOffset={6}>
        {coolingDown
          ? translate(
              'auto.components.quota-routing.QuotaRoutingPage.clearCooldownTooltip',
              'Let this pool accept launches again immediately.'
            )
          : translate(
              'auto.components.quota-routing.QuotaRoutingPage.cooldownTooltip',
              'Pause new launches on this pool for {{value0}}. Rate-limit signals can extend it.',
              { value0: formatRemainingDuration(config.defaultCooldownSec * 1000) }
            )}
      </TooltipContent>
    </Tooltip>
  )
}

/** Per-pool manual-activity admission toggle (issue #596): only pools with an
 *  `admission` config get the control — flipping it must never create a
 *  half-configured pool. */
function ManualActivityPolicyControl({
  pool,
  busy,
  onSetManualActivityPolicy
}: {
  pool: QuotaRoutingPoolStatus
  busy: boolean
  onSetManualActivityPolicy: (poolId: string, policy: PoolManualActivityPolicy) => void
}): React.JSX.Element | null {
  const admission = pool.config.admission
  if (!admission) {
    return null
  }
  const parallel = admission.manualActivityPolicy === 'allow_parallel'
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          <Switch
            checked={parallel}
            disabled={busy}
            aria-label={translate(
              'auto.components.quota-routing.PoolCard.manualPolicyToggle',
              'Human + auto parallel'
            )}
            onCheckedChange={(checked) =>
              onSetManualActivityPolicy(pool.config.poolId, checked ? 'allow_parallel' : 'hold')
            }
          />
          {translate(
            'auto.components.quota-routing.PoolCard.manualPolicyToggle',
            'Human + auto parallel'
          )}
        </span>
      </TooltipTrigger>
      <TooltipContent side="left" sideOffset={6} className="max-w-64">
        {translate(
          'auto.components.quota-routing.PoolCard.manualPolicyToggleTooltip',
          'On: auto launches keep running alongside manual activity in this pool — concurrency and quota reserves still apply. Off: pause auto launches during manual activity and its cooldown.'
        )}
      </TooltipContent>
    </Tooltip>
  )
}

/** Per-pool off-peak hard gate (issue #766): only pools with an
 *  `offPeakDiscount` config get the control — flipping it must never create
 *  a discount block the user did not configure. */
function OffPeakOnlyControl({
  pool,
  busy,
  onSetOffPeakOnly
}: {
  pool: QuotaRoutingPoolStatus
  busy: boolean
  onSetOffPeakOnly: (poolId: string, onlyDuringOffPeak: boolean) => void
}): React.JSX.Element | null {
  const discount = pool.config.offPeakDiscount
  if (!discount) {
    return null
  }
  const only = discount.onlyDuringOffPeak === true
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          <Switch
            checked={only}
            disabled={busy}
            aria-label={translate(
              'auto.components.quota-routing.PoolCard.offPeakOnly',
              'Off-peak only'
            )}
            onCheckedChange={(checked) => onSetOffPeakOnly(pool.config.poolId, checked)}
          />
          {translate('auto.components.quota-routing.PoolCard.offPeakOnly', 'Off-peak only')}
        </span>
      </TooltipTrigger>
      <TooltipContent side="left" sideOffset={6} className="max-w-64">
        {translate(
          'auto.components.quota-routing.PoolCard.offPeakOnlyTooltip',
          'On: this pool is only eligible during off-peak discount windows — peak-priced calls are skipped instead of falling back. Off: the discount only boosts ranking.'
        )}
      </TooltipContent>
    </Tooltip>
  )
}

export function PoolCard({
  pool,
  agents,
  rankedCandidates,
  recommendedId,
  activeTier,
  now,
  busy,
  onClearCooldown,
  onSetCooldown,
  onSetManualActivityPolicy,
  onSetOffPeakOnly
}: {
  pool: QuotaRoutingPoolStatus
  agents: AgentCandidateConfig[]
  rankedCandidates: RankedCandidate[]
  recommendedId: string | null
  activeTier: TaskTier
  now: number
  busy: boolean
  onClearCooldown: (poolId: string) => void
  onSetCooldown: (poolId: string) => void
  onSetManualActivityPolicy: (poolId: string, policy: PoolManualActivityPolicy) => void
  onSetOffPeakOnly: (poolId: string, onlyDuringOffPeak: boolean) => void
}): React.JSX.Element {
  const { config, snapshot } = pool
  const coolingDown = isPoolCoolingDown(snapshot, now)
  const health = poolHealth(pool, now)
  const offPeakActive =
    config.costTier === 'credits' && isOffPeakDiscountActive(config.offPeakDiscount, now)

  return (
    <article
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3.5 text-card-foreground"
      data-testid="pool-card"
      data-pool-id={config.poolId}
      data-health={health}
    >
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              aria-hidden
              className={cn('size-1.5 shrink-0 rounded-full', HEALTH_DOT_CLASS[health])}
            />
            <span className="truncate text-sm font-medium text-foreground">{config.label}</span>
            <QuotaChip tone={COST_TIER_TONE[config.costTier]}>{config.costTier}</QuotaChip>
            {offPeakActive && config.offPeakDiscount ? (
              <QuotaChip tone="success">
                {translate(
                  'auto.components.quota-routing.PoolCard.offPeakActive',
                  'Off-peak {{value0}}% off',
                  { value0: Math.round((1 - config.offPeakDiscount.discountMultiplier) * 100) }
                )}
              </QuotaChip>
            ) : null}
            {!offPeakActive && config.costTier === 'credits' && config.offPeakDiscount ? (
              <QuotaChip tone={config.offPeakDiscount.onlyDuringOffPeak ? 'warning' : 'neutral'}>
                {config.offPeakDiscount.onlyDuringOffPeak
                  ? translate(
                      'auto.components.quota-routing.PoolCard.offPeakOnlyPeakNow',
                      'Off-peak only · peak pricing'
                    )
                  : translate('auto.components.quota-routing.PoolCard.peakPricing', 'Peak pricing')}
              </QuotaChip>
            ) : null}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.quota-routing.PoolCard.inFlight',
              '{{value0}}/{{value1}} in flight',
              {
                value0: snapshot.activeInFlight,
                value1: config.maxConcurrency
              }
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <OffPeakOnlyControl pool={pool} busy={busy} onSetOffPeakOnly={onSetOffPeakOnly} />
          <ManualActivityPolicyControl
            pool={pool}
            busy={busy}
            onSetManualActivityPolicy={onSetManualActivityPolicy}
          />
          <CooldownButton
            pool={pool}
            busy={busy}
            coolingDown={coolingDown}
            onClearCooldown={onClearCooldown}
            onSetCooldown={onSetCooldown}
          />
        </div>
      </header>

      <CooldownBanner snapshot={snapshot} now={now} />
      <AdmissionBanner snapshot={snapshot} />
      <PoolQuotaSection pool={pool} now={now} />
      <AgentList
        agents={agents}
        rankedCandidates={rankedCandidates}
        recommendedId={recommendedId}
        activeTier={activeTier}
      />
    </article>
  )
}
