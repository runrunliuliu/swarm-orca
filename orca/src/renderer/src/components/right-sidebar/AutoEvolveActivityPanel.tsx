import { useEffect, useMemo, useState } from 'react'
import { BellOff, ExternalLink, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { navigateToAutoEvolveCenter } from '../auto-evolve-center/auto-evolve-navigation'
import type { AutoEvolveAttentionState } from '../../../../shared/auto-evolve-center-types'
import { useAutoEvolveCenter } from '../auto-evolve-center/use-auto-evolve-center'
import {
  decisionRecordActionLabel,
  decisionRecordActionPillClass,
  decisionRecordReasonLabel
} from '../auto-evolve-center/AutonomousDecisionRecordsSection'
import { itemStateLabel, stopCodeLabel } from '../auto-evolve-center/auto-evolve-center-labels'
import {
  formatCenterAge,
  itemProject,
  runProject,
  uniqueStops
} from '../auto-evolve-center/auto-evolve-center-model'
import '../auto-evolve-center/auto-evolve-center.css'

const ACTIVE_STATES = new Set(['Starting', 'Running', 'Validating', 'NeedsDecision', 'ReadyForReview'])
const RECENT_RECORD_LIMIT = 8

/**
 * Collapsible right-sidebar live activity bar for Auto Evolve (#395).
 * Displays current execution project, task, phase, and recent selection, skip,
 * pause and resume reasons. Remains fully functional when OS notifications are
 * denied, and deep-links into the full filterable activity view.
 */
export function AutoEvolveActivityPanel({
  isVisible
}: {
  isVisible: boolean
}): React.JSX.Element {
  const model = useAutoEvolveCenter()
  const [attention, setAttention] = useState<AutoEvolveAttentionState | null>(null)

  useEffect(() => {
    if (!isVisible) {
      return
    }
    const api = window.api?.autoEvolveCenter
    if (!api) {
      return
    }
    let active = true
    if (api.getAttentionState) {
      void api.getAttentionState().then((state) => {
        if (active && state) {
          setAttention(state)
        }
      })
    }
    const unsub = api.onAttentionUpdated?.((state) => {
      if (active) {
        setAttention(state)
      }
    })
    return () => {
      active = false
      unsub?.()
    }
  }, [isVisible])

  const { status, snapshot, now, refresh } = model

  const activeItems = useMemo(() => {
    if (!snapshot) {
      return []
    }
    return snapshot.items.filter((item) => ACTIVE_STATES.has(item.state))
  }, [snapshot])

  const stops = useMemo(() => uniqueStops(snapshot?.stops), [snapshot?.stops])
  const recentRecords = useMemo(
    () => (snapshot?.decisionRecords ?? []).slice(0, RECENT_RECORD_LIMIT),
    [snapshot?.decisionRecords]
  )

  if (status === 'unconfigured') {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground"
        data-testid="right-sidebar-auto-evolve-unconfigured"
      >
        <p>
          {translate(
            'auto.components.right.sidebar.autoEvolve.unconfigured',
            'Auto Evolve is not configured on this host.'
          )}
        </p>
      </div>
    )
  }

  return (
    <div
      className="ae-scope scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3"
      data-testid="right-sidebar-auto-evolve"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          {translate('auto.components.right.sidebar.autoEvolve.title', 'Auto Evolve live')}
        </span>
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void refresh()}
            aria-label={translate('auto.components.right.sidebar.autoEvolve.refresh', 'Refresh')}
          >
            <RefreshCw className="size-3" />
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() => navigateToAutoEvolveCenter({ view: 'activity' })}
          >
            {translate('auto.components.right.sidebar.autoEvolve.fullRecords', 'Full records')}
            <ExternalLink className="ml-1 size-3" />
          </Button>
        </div>
      </div>

      {attention?.permissionBlocked ? (
        <div
          className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground"
          data-testid="right-sidebar-permission-notice"
        >
          <BellOff className="size-3.5 shrink-0" aria-hidden />
          <span>
            {translate(
              'auto.components.right.sidebar.autoEvolve.permissionBlocked',
              'System notifications denied — live activity remains available here.'
            )}
          </span>
        </div>
      ) : null}

      {!snapshot ? (
        <p className="py-4 text-center text-xs text-muted-foreground">
          {status === 'error'
            ? (model.error ??
              translate('auto.components.auto-evolve-center.loadError', 'Failed to load.'))
            : translate('auto.components.auto-evolve-center.loading', 'Loading Auto Evolve…')}
        </p>
      ) : (
        <>
          <section className="ae-card flex flex-col gap-2 p-2.5" data-testid="ae-sidebar-current">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[11px] font-semibold text-foreground">
                {translate(
                  'auto.components.right.sidebar.autoEvolve.currentExecution',
                  'Current execution'
                )}
              </h3>
              <span className="text-[10.5px] tabular-nums text-muted-foreground">
                {snapshot.runs.length > 0
                  ? snapshot.runs.map((run) => runProject(run)).join(', ')
                  : translate('auto.components.right.sidebar.autoEvolve.noActiveProject', 'Idle')}
              </span>
            </div>

            {activeItems.length === 0 ? (
              <p className="text-[11px] text-muted-foreground">
                {stops.length > 0
                  ? `${translate('auto.components.right.sidebar.autoEvolve.pausedBy', 'Paused')}: ${stopCodeLabel(stops[0].code)}`
                  : translate(
                      'auto.components.right.sidebar.autoEvolve.noActiveTasks',
                      'No task is currently executing.'
                    )}
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {activeItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() =>
                      navigateToAutoEvolveCenter({
                        view:
                          item.kind === 'decision'
                            ? 'decisions'
                            : item.kind === 'review'
                              ? 'reviews'
                              : 'overview'
                      })
                    }
                    className="flex flex-col gap-0.5 rounded border border-border/70 bg-background/60 px-2 py-1.5 text-left transition-colors hover:bg-accent/50"
                  >
                    <div className="flex items-center justify-between gap-1.5 text-[11px]">
                      <span className="truncate font-medium text-foreground">
                        #{item.issue} {item.title}
                      </span>
                      <span className="ae-pill ae-pill--xs ae-pill--info shrink-0">
                        {itemStateLabel(item.state)}
                      </span>
                    </div>
                    <span className="truncate text-[10.5px] text-muted-foreground">
                      {itemProject(item)}
                      {item.agent ? ` · ${item.agent}` : ''}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="ae-card flex flex-col overflow-hidden" data-testid="ae-sidebar-recent">
            <div className="ae-hairline-b flex items-center justify-between px-2.5 py-2">
              <h3 className="text-[11px] font-semibold text-foreground">
                {translate(
                  'auto.components.right.sidebar.autoEvolve.recentDecisions',
                  'Recent decisions & events'
                )}
              </h3>
              <span className="text-[10.5px] tabular-nums text-muted-foreground">
                {recentRecords.length}
              </span>
            </div>

            {recentRecords.length === 0 ? (
              <p className="px-2.5 py-4 text-center text-[11px] text-muted-foreground">
                {translate(
                  'auto.components.right.sidebar.autoEvolve.noRecords',
                  'No autonomous decisions recorded yet.'
                )}
              </p>
            ) : (
              <div className="ae-rows flex flex-col">
                {recentRecords.map((record) => (
                  <div key={record.id} className="flex flex-col gap-1 px-2.5 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <div className="flex flex-wrap items-center gap-1 text-[11px]">
                        <span
                          className={`ae-pill ae-pill--xs ${decisionRecordActionPillClass(record.action)}`}
                        >
                          {decisionRecordActionLabel(record.action)}
                        </span>
                        {record.issue ? (
                          <span className="font-mono text-[10.5px] text-foreground">
                            #{record.issue}
                          </span>
                        ) : null}
                      </div>
                      <span className="text-[10px] tabular-nums text-muted-foreground">
                        {formatCenterAge(record.at, now)}
                      </span>
                    </div>
                    <span className="truncate text-[11px] font-medium text-foreground/90">
                      {decisionRecordReasonLabel(record.reasonCode)}
                    </span>
                    {record.project ? (
                      <span className="truncate text-[10px] text-muted-foreground">
                        {record.project}
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}

export default AutoEvolveActivityPanel
