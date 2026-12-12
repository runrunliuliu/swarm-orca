import React from 'react'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import { formatPoolHintTooltip, type AgentQuotaHint } from '@/hooks/useQuotaRoutingRecommendation'
import type { AgentRowRecommendation } from './agent-row-recommendation'

/** One tooltip for every agent row surface: the recommended row explains its own
 *  candidate and pool; any other row with quota data explains that candidate. */
export function agentRowQuotaTooltip(
  recommendation: AgentRowRecommendation | null | undefined,
  quotaHint: AgentQuotaHint | null | undefined
): string | undefined {
  return recommendation
    ? recommendation.tooltip
    : quotaHint
      ? formatPoolHintTooltip(quotaHint.candidate, quotaHint.pool)
      : undefined
}

export function AgentRowRecommendedBadge({ className }: { className?: string }): React.JSX.Element {
  return (
    <span
      className={cn(
        'shrink-0 rounded bg-accent px-1.5 py-0.5 text-[10px] font-medium text-accent-foreground',
        className
      )}
      data-testid="agent-combobox-recommended-badge"
    >
      {translate('auto.components.agent.AgentCombobox.recommended', 'Recommended')}
    </span>
  )
}

export function AgentRowPoolWarning({
  className,
  hint
}: {
  className?: string
  hint: AgentQuotaHint | null | undefined
}): React.JSX.Element | null {
  if (!hint?.isCooldownOrFull) {
    return null
  }
  return (
    <span
      className={cn(
        'ml-auto shrink-0 truncate max-w-[9rem] rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground',
        className
      )}
      data-testid="agent-combobox-pool-warning"
    >
      {hint.candidate.summary}
    </span>
  )
}

/** `model · summary` content shared by the stacked combobox row and single-line rows. */
export function AgentRowRecommendedSummary({
  recommendation
}: {
  recommendation: AgentRowRecommendation
}): React.JSX.Element {
  return (
    <>
      {recommendation.appliedModel ? (
        <span className="font-mono" data-testid="agent-combobox-recommended-model">
          {recommendation.appliedModel}
        </span>
      ) : null}
      {recommendation.appliedModel ? ' · ' : ''}
      {recommendation.summary}
    </>
  )
}
