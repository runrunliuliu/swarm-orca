import { PauseCircle } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import {
  centerRunState,
  formatCenterRemaining,
  renewableCenterRuns,
  runSummary
} from './auto-evolve-center-model'
import { centerAttention } from './auto-evolve-attention-model'
import { stopCodeLabel, stopScopeLabel } from './auto-evolve-center-labels'
import { AuthorizationRenewBanner } from './AuthorizationRenewConfirm'

function runStateText(
  kind: ReturnType<typeof centerRunState>['kind'],
  stopReason: string | null
): string {
  switch (kind) {
    case 'none':
      return translate(
        'auto.components.auto-evolve-center.rail.noRuns',
        'No active authorization reported.'
      )
    case 'expired':
      return translate('auto.components.auto-evolve-center.runStrip.expired', 'authorization expired')
    case 'paused':
      return stopReason
        ? translate('auto.components.auto-evolve-center.runStrip.pausedBecause', 'paused · {{reason}}', {
            reason: stopReason
          })
        : translate('auto.components.auto-evolve-center.runStrip.paused', 'paused')
    case 'exhausted':
      return translate('auto.components.auto-evolve-center.runStrip.exhausted', 'round limit reached')
    case 'running':
      return translate('auto.components.auto-evolve-center.runStrip.running', 'running')
  }
}

/**
 * Compact Auto Evolve status strip (design §8.1 fig.1/2/4): the headline run
 * state with its primary reason, authorization progress, remaining time,
 * pending count and one-click pause. Renders nothing until a snapshot arrives;
 * unconfigured hosts hide it entirely.
 */
export function AutoEvolveRunStrip({
  model,
  onOpenDecisions,
  compact = false,
  suppressRenewalBanners = false,
  minimal = false
}: {
  model: AutoEvolveCenterModel
  onOpenDecisions?: () => void
  compact?: boolean
  /** The overview renders its own renewal banner; the strip must not duplicate it. */
  suppressRenewalBanners?: boolean
  /** Center-page header (#718): status + pause only — the metrics band owns
   *  the counts so the header never repeats them. */
  minimal?: boolean
}): React.JSX.Element | null {
  const { snapshot, now, pending, pause, renewAuthorization } = model
  if (!snapshot) {
    return null
  }
  const summary = runSummary(snapshot.runs, now)
  const state = centerRunState(snapshot.runs, snapshot.stops, now)
  const renewableRuns = !suppressRenewalBanners
    ? renewableCenterRuns(snapshot.runs, now)
    : []
  const pauseable = state.kind === 'running'
  const stopReason = state.stop
    ? `${stopScopeLabel(state.stop)} · ${stopCodeLabel(state.stop.code)}`
    : null
  const pendingPause = pending.has('pause')
  // Shared attention summary (#392): live decision groups (expired excluded)
  // plus reviews — the same numbers the entry badge and overview show.
  const attention = model.attention ?? centerAttention(snapshot, now)
  const decisionCount = attention.confirmableCount + attention.pendingCount
  const reviewCount = attention.reviewCount

  return (
    <div
      data-testid="auto-evolve-run-strip"
      className={cn(
        'ae-strip flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-3 py-1.5 text-xs text-muted-foreground',
        compact && 'px-2 py-1'
      )}
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
        <span
          className={cn(
            'size-2 rounded-full',
            state.kind === 'running'
              ? 'bg-status-success'
              : state.kind === 'paused' || state.kind === 'exhausted'
                ? 'bg-status-warning'
                : 'bg-muted-foreground/50'
          )}
          aria-hidden
        />
        {translate('auto.components.auto-evolve-center.runStrip.title', 'Auto Evolve')}
        {state.kind === 'none' ? (
          <span className="text-muted-foreground">{runStateText(state.kind, stopReason)}</span>
        ) : (
          <span className="ae-pill ae-pill--neutral ae-pill--wrap">
            {runStateText(state.kind, stopReason)}
          </span>
        )}
      </span>
      <span>
        {translate(
          'auto.components.auto-evolve-center.runStrip.single',
          'One task at a time per project'
        )}
      </span>
      {minimal ? null : summary.max > 0 ? (
        <span className="tabular-nums">
          {translate('auto.components.auto-evolve-center.runStrip.authorization', 'authorized')}{' '}
          <b className="font-medium text-foreground">
            {summary.used} / {summary.max}
          </b>
        </span>
      ) : null}
      {minimal ? null : summary.remainingMs !== null ? (
        <span className="tabular-nums">
          {translate('auto.components.auto-evolve-center.runStrip.remaining', 'remaining')}{' '}
          <b className="font-medium text-foreground">
            {formatCenterRemaining(summary.remainingMs)}
          </b>
        </span>
      ) : null}
      {minimal ? null : decisionCount + reviewCount > 0 ? (
        <span className="tabular-nums">
          {translate('auto.components.auto-evolve-center.runStrip.needsHuman', 'needs you')}{' '}
          <b className="font-medium text-foreground">{decisionCount + reviewCount}</b>
        </span>
      ) : null}
      <span className="ml-auto flex items-center gap-1.5">
        {minimal ? null : onOpenDecisions && decisionCount + reviewCount > 0 ? (
          <Button size="xs" variant="secondary" onClick={onOpenDecisions}>
            {translate(
              'auto.components.auto-evolve-center.runStrip.openDecisions',
              'Review {{count}} pending',
              { count: decisionCount + reviewCount }
            )}
          </Button>
        ) : null}
        {pauseable ? (
          <Button size="xs" variant="ghost" disabled={pendingPause} onClick={() => void pause()}>
            <PauseCircle className="size-3.5" />
            {translate('auto.components.auto-evolve-center.runStrip.pause', 'Pause new tasks')}
          </Button>
        ) : null}
      </span>
      {renewableRuns.map((run) => (
        <div key={run.repo} className="basis-full">
          <AuthorizationRenewBanner
            run={run}
            kind={run.deadlineAt <= now ? 'expired' : 'exhausted'}
            pending={pending.has(`renew-authorization:${run.repo}`)}
            onRenewAuthorization={renewAuthorization}
          />
        </div>
      ))}
    </div>
  )
}
