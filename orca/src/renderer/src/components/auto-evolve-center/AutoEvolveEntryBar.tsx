import type { AutoEvolveCenterTab, AutoEvolveCenterView } from './auto-evolve-center-tabs'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { AutoEvolveRunStrip } from './AutoEvolveRunStrip'
import { partitionCenterItems } from './auto-evolve-center-model'

const TABS: readonly AutoEvolveCenterTab[] = ['tasks', 'evolve']

function tabLabel(tab: AutoEvolveCenterTab): string {
  switch (tab) {
    case 'tasks':
      return translate('auto.components.auto-evolve-center.entry.tasks', 'All tasks')
    case 'evolve':
      return translate('auto.components.auto-evolve-center.entry.evolve', 'Auto Evolve')
  }
}

/**
 * Tasks-page entry row (design §8.1 fig.1/4): two top-level views only — the
 * task list and the single Auto Evolve entry, whose badge counts pending
 * decisions + reviews. The center's own Decisions/Reviews subtabs live inside
 * the page, so the same concepts never appear twice in one chrome. Independent
 * of the selected task source and hidden entirely when unconfigured.
 */
export function AutoEvolveEntryBar({
  model,
  tab,
  onTabChange
}: {
  model: AutoEvolveCenterModel
  tab: AutoEvolveCenterTab
  onTabChange: (tab: AutoEvolveCenterTab, view?: AutoEvolveCenterView) => void
}): React.JSX.Element | null {
  const { status, snapshot } = model
  if (status === 'error' && !snapshot) {
    return (
      <p role="alert" className="text-xs text-destructive">
        {translate('auto.components.auto-evolve-center.loadError', 'Failed to load.')}
      </p>
    )
  }
  if (!model.available || status === 'loading' || !snapshot) {
    return null
  }
  const streams = partitionCenterItems(snapshot)
  const pending = streams.decisionGroups.length + streams.reviews.length
  const counts: Record<AutoEvolveCenterTab, number | null> = {
    tasks: null,
    evolve: pending
  }
  return (
    <div className="flex flex-col gap-1.5" data-testid="auto-evolve-entry-bar">
      <div className="flex flex-wrap items-center gap-1">
        {TABS.map((id) => {
          const count = counts[id]
          return (
            <button
              key={id}
              type="button"
              aria-pressed={tab === id}
              onClick={() => onTabChange(id)}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors',
                tab === id
                  ? 'bg-muted text-foreground shadow-sm'
                  : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
              )}
            >
              {tabLabel(id)}
              {count !== null && count > 0 ? (
                <span className="rounded-full bg-muted px-1.5 text-[10px] tabular-nums text-muted-foreground">
                  {count}
                </span>
              ) : null}
            </button>
          )
        })}
      </div>
      {tab === 'tasks' ? (
        <AutoEvolveRunStrip
          model={model}
          compact
          onOpenDecisions={() =>
            onTabChange('evolve', streams.reviews.length > 0 ? 'reviews' : 'decisions')
          }
        />
      ) : null}
    </div>
  )
}
