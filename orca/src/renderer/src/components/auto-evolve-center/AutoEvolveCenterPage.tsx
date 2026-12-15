import { useState } from 'react'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type { AutoEvolveCenterSnapshot } from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterStream } from './auto-evolve-center-tabs'
import { partitionCenterItems } from './auto-evolve-center-model'
import { DecisionStream } from './DecisionStream'
import { NotificationStream, ReviewStream } from './ItemStreams'
import { CenterRail } from './CenterRail'
import { AutoEvolveRunStrip } from './AutoEvolveRunStrip'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

const STREAMS: readonly AutoEvolveCenterStream[] = ['decisions', 'reviews', 'notifications']

function streamLabel(stream: AutoEvolveCenterStream): string {
  switch (stream) {
    case 'decisions':
      return translate('auto.components.auto-evolve-center.stream.decisions', 'Decisions')
    case 'reviews':
      return translate('auto.components.auto-evolve-center.stream.reviews', 'Reviews')
    case 'notifications':
      return translate('auto.components.auto-evolve-center.stream.notifications', 'Notifications')
  }
}

/**
 * Auto Evolve decision center (design §8.1 fig.2/3): Decisions / Reviews /
 * Notifications streams over the live snapshot, with the guardrail + policy
 * rail. `initialStream` lets the Tasks-page tabs deep-link into a stream.
 */
export function AutoEvolveCenterPage({
  model,
  initialStream = 'decisions'
}: {
  model: AutoEvolveCenterModel
  initialStream?: AutoEvolveCenterStream
}): React.JSX.Element {
  const { status, snapshot, error } = model
  const [stream, setStream] = useState<AutoEvolveCenterStream>(initialStream)

  if (status === 'unconfigured') {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.unconfigured',
          'Auto Evolve is not configured on this host.'
        )}
      </div>
    )
  }
  if (!snapshot) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
        {status === 'error'
          ? (error ?? translate('auto.components.auto-evolve-center.loadError', 'Failed to load.'))
          : translate('auto.components.auto-evolve-center.loading', 'Loading Auto Evolve…')}
      </div>
    )
  }
  return <CenterBody model={model} snapshot={snapshot} stream={stream} setStream={setStream} />
}

function CenterBody({
  model,
  snapshot,
  stream,
  setStream
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  stream: AutoEvolveCenterStream
  setStream: (stream: AutoEvolveCenterStream) => void
}): React.JSX.Element {
  const streams = partitionCenterItems(snapshot)
  const counts: Record<AutoEvolveCenterStream, number> = {
    decisions: streams.decisionGroups.length,
    reviews: streams.reviews.length,
    notifications: streams.notifications.length
  }
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden"
      data-testid="auto-evolve-center"
    >
      <AutoEvolveRunStrip model={model} />
      <nav
        className="flex items-center gap-1 border-b border-border/60"
        aria-label={translate('auto.components.auto-evolve-center.runStrip.title', 'Auto Evolve')}
      >
        {STREAMS.map((id) => {
          const count = counts[id]
          const selected = stream === id
          return (
            <button
              key={id}
              type="button"
              aria-pressed={selected}
              onClick={() => setStream(id)}
              className={cn(
                '-mb-px inline-flex h-8 items-center gap-1.5 border-b-2 px-2.5 text-xs transition-colors',
                selected
                  ? 'border-foreground font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
            >
              {streamLabel(id)}
              <span
                className={cn(
                  'rounded-full px-1.5 text-[10px] tabular-nums',
                  count > 0 ? 'bg-muted text-foreground' : 'text-muted-foreground/60'
                )}
              >
                {count}
              </span>
            </button>
          )
        })}
      </nav>
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto lg:grid lg:grid-cols-[minmax(0,1fr)_280px] lg:overflow-hidden">
        <div className="scrollbar-sleek shrink-0 pr-1 lg:min-h-0 lg:overflow-y-auto">
          {stream === 'decisions' ? (
            <DecisionStream model={model} snapshot={snapshot} />
          ) : stream === 'reviews' ? (
            <ReviewStream model={model} items={streams.reviews} />
          ) : (
            <NotificationStream items={streams.notifications} />
          )}
        </div>
        <div className="scrollbar-sleek shrink-0 lg:min-h-0 lg:overflow-y-auto">
          <CenterRail model={model} snapshot={snapshot} />
        </div>
      </div>
    </div>
  )
}
