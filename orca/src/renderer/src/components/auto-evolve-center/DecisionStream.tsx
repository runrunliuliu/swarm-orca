import { useMemo, useState } from 'react'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type { AutoEvolveCenterSnapshot } from '../../../../shared/auto-evolve-center-types'
import type { DecisionGroup } from './auto-evolve-center-model'
import { partitionCenterItems } from './auto-evolve-center-model'
import { centerAttention } from './auto-evolve-attention-model'
import { DecisionGroupCard, decisionTypeLabel } from './DecisionGroupCard'
import { DecisionDetailSheet, type DecisionDrawerTarget } from './DecisionDetailSheet'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

const TYPE_FILTERS = ['all', 'product', 'technical', 'permission', 'resource', 'delivery'] as const
type TypeFilter = (typeof TYPE_FILTERS)[number]

function typeFilterLabel(filter: TypeFilter): string {
  if (filter === 'all') {
    return translate('auto.components.auto-evolve-center.stream.all', 'All')
  }
  return decisionTypeLabel(filter)
}

/** Decisions stream: aggregated cards plus the detail/policy drawer. */
export function DecisionStream({
  model,
  snapshot
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
}): React.JSX.Element {
  const { now } = model
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')
  const [drawer, setDrawer] = useState<DecisionDrawerTarget | null>(null)
  const groups = useMemo(() => partitionCenterItems(snapshot).decisionGroups, [snapshot])
  // The shared attention summary owns the order (#392): actionable high-impact
  // first, then deadline, blocked-task count, stable key — expired last.
  const attention = useMemo(
    () => model.attention ?? centerAttention(snapshot, now),
    [model.attention, snapshot, now]
  )
  const ordered = useMemo(() => {
    const rank = new Map(attention.decisions.map((entry, index) => [entry.key, index]))
    return [...groups].sort(
      (a, b) =>
        (rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(b.key) ?? Number.MAX_SAFE_INTEGER)
    )
  }, [groups, attention])
  const filtered = useMemo(
    () =>
      typeFilter === 'all'
        ? ordered
        : ordered.filter((group) => group.decision.type === typeFilter),
    [ordered, typeFilter]
  )
  const presentTypes = useMemo(() => new Set(groups.map((group) => group.decision.type)), [groups])

  const openDrawer = (group: DecisionGroup, choice: string | null): void => {
    // Freeze the member set at open time: a poll that adds/removes items or
    // flips a recheck flag must not silently change what confirm submits.
    setDrawer({
      group,
      ids: group.items.map((item) => item.id),
      initialChoice: choice
    })
  }

  return (
    <div className="flex min-h-0 flex-col gap-2.5" data-testid="decision-stream">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 basis-64">
          {translate(
            'auto.components.auto-evolve-center.stream.rule',
            'Only choices that change the next action land here; quota waits and routine progress stay in Notifications.'
          )}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          {TYPE_FILTERS.filter((filter) => filter === 'all' || presentTypes.has(filter)).map(
            (filter) => (
              <button
                key={filter}
                type="button"
                aria-pressed={typeFilter === filter}
                onClick={() => setTypeFilter(filter)}
                className={cn(
                  'h-6 rounded-full px-2.5 text-[11px] transition-colors',
                  typeFilter === filter
                    ? 'bg-muted font-medium text-foreground'
                    : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
                )}
              >
                {typeFilterLabel(filter)}
              </button>
            )
          )}
        </div>
      </div>
      {filtered.length === 0 ? (
        <p className="rounded-md border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.stream.emptyDecisions',
            'No pending decisions. Quiet moments stay in Notifications.'
          )}
        </p>
      ) : (
        filtered.map((group) => (
          <DecisionGroupCard
            key={group.key}
            group={group}
            now={now}
            stale={model.stale}
            pending={model.pending.has(
              `decide:${group.items
                .map((i) => i.id)
                .sort()
                .join(',')}`
            )}
            onOpenDetail={(choice) => openDrawer(group, choice)}
          />
        ))
      )}
      <DecisionDetailSheet
        key={drawer ? `${drawer.group.key}:${drawer.ids.join(',')}` : 'closed'}
        target={drawer}
        model={model}
        snapshot={snapshot}
        onClose={() => setDrawer(null)}
      />
    </div>
  )
}
