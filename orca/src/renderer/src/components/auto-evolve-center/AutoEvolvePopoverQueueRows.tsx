import { AlertTriangle, ChevronRight, FileText, Package, Play } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { isManualResumableAutoEvolveStop } from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveAttentionSummary } from './auto-evolve-sidebar-attention'

export type AutoEvolvePopoverJump = (
  view: 'overview' | 'decisions' | 'reviews' | 'activity',
  activityStop?: { repo: string; poolId?: string }
) => void

type AutoEvolvePopoverQueueRowsProps = {
  summary: AutoEvolveAttentionSummary
  onJump: AutoEvolvePopoverJump
}

/** Read-only queue rows of the quick-decisions popover (#692): guardrail
 *  stops, pending reviews, and accepted deliveries awaiting delivery. Each
 *  row deep-links into the matching Auto Evolve center view. */
export function AutoEvolvePopoverQueueRows({
  summary,
  onJump
}: AutoEvolvePopoverQueueRowsProps): React.JSX.Element {
  return (
    <>
      {summary.circuitBreakStops.map((stop) => {
        const poolLabel = stop.scope === 'pool' && stop.target ? `Pool ${stop.target}` : null
        const label = [stop.project || stop.repo, poolLabel].filter(Boolean).join(' · ')
        const resumable = isManualResumableAutoEvolveStop(stop)
        const activityStop =
          resumable && stop.target ? { repo: stop.repo, poolId: stop.target } : undefined
        return (
          <button
            key={`${stop.repo}|${stop.scope ?? ''}|${stop.target ?? ''}|${stop.code}`}
            type="button"
            onClick={() => onJump('activity', activityStop)}
            data-testid="auto-evolve-popover-circuit-break"
            className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-xs transition-colors hover:bg-accent"
          >
            <AlertTriangle className="size-3.5 shrink-0 text-status-warning" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {stop.code.replace(/_/g, ' ')}
              {label ? ` · ${label}` : ''}
              {resumable
                ? ` · ${translate(
                    'auto.components.auto-evolve-center.popover.poolResumeReady',
                    'admitted · resume ready'
                  )}`
                : ''}
            </span>
            <span className="shrink-0 text-muted-foreground">
              {translate('auto.components.auto-evolve-center.popover.openActivity', 'Activity')}
            </span>
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        )
      })}
      {summary.resumablePoolStops.map((stop) => {
        const label = stop.project || stop.repo
        return (
          <button
            key={`resume|${stop.repo}|${stop.target ?? ''}`}
            type="button"
            onClick={() =>
              onJump('activity', { repo: stop.repo, poolId: stop.target ?? undefined })
            }
            data-testid="auto-evolve-popover-pool-resume"
            className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-xs transition-colors hover:bg-accent"
          >
            <Play className="size-3.5 shrink-0 text-status-success" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {translate(
                'auto.components.auto-evolve-center.popover.poolResumeRow',
                'Pool {{pool}} admitted · resume ready',
                { pool: stop.target ?? '' }
              )}
              {label ? ` · ${label}` : ''}
            </span>
            <span className="shrink-0 text-muted-foreground">
              {translate('auto.components.auto-evolve-center.activity.resumePool', 'Resume pool')}
            </span>
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        )
      })}
      {summary.reviewCount > 0 ? (
        <button
          type="button"
          onClick={() => onJump('reviews')}
          data-testid="auto-evolve-popover-pending-reviews"
          className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-xs transition-colors hover:bg-accent"
        >
          <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {translate(
              'auto.components.auto-evolve-center.popover.pendingReviews',
              '{{count}} pending reviews',
              { count: summary.reviewCount }
            )}
          </span>
          <span className="shrink-0 text-muted-foreground">
            {translate('auto.components.auto-evolve-center.popover.handleLater', 'Review queue')}
          </span>
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      ) : null}
      {summary.pendingDeliveryCount > 0 ? (
        <button
          type="button"
          onClick={() => onJump('reviews')}
          data-testid="auto-evolve-popover-pending-deliveries"
          className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-xs transition-colors hover:bg-accent"
        >
          <Package className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {translate(
              'auto.components.auto-evolve-center.popover.pendingDeliveries',
              '{{count}} awaiting delivery',
              { count: summary.pendingDeliveryCount }
            )}
          </span>
          <span className="shrink-0 text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.popover.deliveryQueue',
              'Delivery queue'
            )}
          </span>
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      ) : null}
    </>
  )
}
