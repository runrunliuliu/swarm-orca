import { PauseCircle } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { formatCenterRemaining, partitionCenterItems, runSummary } from './auto-evolve-center-model'

/**
 * Compact Auto Evolve status strip (design §8.1 fig.1/2): authorization
 * progress, remaining authorization time, pause state and one-click pause.
 * Renders nothing until a snapshot arrives; unconfigured hosts hide it entirely.
 */
export function AutoEvolveRunStrip({
  model,
  onOpenDecisions,
  compact = false
}: {
  model: AutoEvolveCenterModel
  onOpenDecisions?: () => void
  compact?: boolean
}): React.JSX.Element | null {
  const { snapshot, now, pending, pause } = model
  if (!snapshot) {
    return null
  }
  const summary = runSummary(snapshot.runs, now)
  const paused = summary.liveCount === 0
  const pendingPause = pending.has('pause')
  const streams = partitionCenterItems(snapshot)
  const decisionCount = streams.decisionGroups.length
  const reviewCount = streams.reviews.length

  return (
    <div
      data-testid="auto-evolve-run-strip"
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border/50 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground',
        compact && 'px-2 py-1'
      )}
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
        <span
          className={cn(
            'size-2 rounded-full',
            paused ? 'bg-muted-foreground/50' : 'bg-status-success'
          )}
          aria-hidden
        />
        {translate('auto.components.auto-evolve-center.runStrip.title', 'Auto Evolve')}
        <span className="text-muted-foreground">
          {snapshot.runs.length === 0
            ? translate(
                'auto.components.auto-evolve-center.rail.noRuns',
                'No active authorization reported.'
              )
            : paused
              ? translate('auto.components.auto-evolve-center.runStrip.paused', 'paused')
              : translate('auto.components.auto-evolve-center.runStrip.running', 'running')}
        </span>
      </span>
      <span>
        {translate(
          'auto.components.auto-evolve-center.runStrip.single',
          'One task at a time per project'
        )}
      </span>
      {summary.max > 0 ? (
        <span className="tabular-nums">
          {translate('auto.components.auto-evolve-center.runStrip.authorization', 'authorized')}{' '}
          <b className="font-medium text-foreground">
            {summary.used} / {summary.max}
          </b>
        </span>
      ) : null}
      {summary.remainingMs !== null ? (
        <span className="tabular-nums">
          {translate('auto.components.auto-evolve-center.runStrip.remaining', 'remaining')}{' '}
          <b className="font-medium text-foreground">
            {formatCenterRemaining(summary.remainingMs)}
          </b>
        </span>
      ) : null}
      {decisionCount + reviewCount > 0 ? (
        <span className="tabular-nums">
          {translate('auto.components.auto-evolve-center.runStrip.needsHuman', 'needs you')}{' '}
          <b className="font-medium text-foreground">{decisionCount + reviewCount}</b>
        </span>
      ) : null}
      <span className="ml-auto flex items-center gap-1.5">
        {onOpenDecisions && decisionCount > 0 ? (
          <Button size="xs" variant="secondary" onClick={onOpenDecisions}>
            {translate(
              'auto.components.auto-evolve-center.runStrip.openDecisions',
              'Review {{count}} pending',
              { count: decisionCount }
            )}
          </Button>
        ) : null}
        {!paused ? (
          <Button size="xs" variant="ghost" disabled={pendingPause} onClick={() => void pause()}>
            <PauseCircle className="size-3.5" />
            {translate('auto.components.auto-evolve-center.runStrip.pause', 'Pause new tasks')}
          </Button>
        ) : null}
      </span>
    </div>
  )
}
