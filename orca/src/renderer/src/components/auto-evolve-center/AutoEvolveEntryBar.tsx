import type { AutoEvolveCenterTab, AutoEvolveCenterView } from './auto-evolve-center-tabs'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { AutoEvolveRunStrip } from './AutoEvolveRunStrip'
import { centerAttention } from './auto-evolve-attention-model'
import './auto-evolve-center.css'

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
  const { status, snapshot, stale, fetchedAt } = model
  if (status === 'error' && !snapshot) {
    return (
      <p role="alert" className="flex items-center gap-2 text-xs text-destructive">
        {translate('auto.components.auto-evolve-center.loadError', 'Failed to load.')}
        <button
          type="button"
          className="text-foreground underline underline-offset-2"
          onClick={() => void model.refresh()}
        >
          {translate('auto.components.auto-evolve-center.retry', 'Retry')}
        </button>
      </p>
    )
  }
  if (!model.available || status === 'loading' || !snapshot) {
    return null
  }
  // Every count comes from the shared attention summary (#392): live
  // (non-expired) decision groups plus reviews; expired groups keep their
  // own count and never inflate the badge.
  const attention = model.attention ?? centerAttention(snapshot, model.now)
  const pending = attention.confirmableCount + attention.pendingCount + attention.reviewCount
  // Badge follows the same target rule as the overview strip: reviews keep the
  // blue, a decisions-only backlog reads amber.
  const pendingTone = attention.reviewCount > 0 ? 'ae-pill--info' : 'ae-pill--warning'
  const counts: Record<AutoEvolveCenterTab, number | null> = {
    tasks: null,
    evolve: pending
  }
  return (
    <div className="ae-scope flex flex-col gap-1.5" data-testid="auto-evolve-entry-bar">
      {stale ? (
        <p role="alert" className="text-xs text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.stale',
            'Last updated {{time}} — refresh pending, confirmations disabled.',
            { time: fetchedAt ? new Date(fetchedAt).toLocaleTimeString() : '—' }
          )}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1">
        {TABS.map((id) => {
          const count = counts[id]
          const selected = tab === id
          return (
            <button
              key={id}
              type="button"
              aria-pressed={selected}
              onClick={() => onTabChange(id)}
              className={cn(
                '-mb-px inline-flex h-7 items-center gap-1.5 border-b-2 px-2.5 text-xs transition-colors',
                selected
                  ? 'border-foreground font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
            >
              {id === 'evolve' && selected ? (
                <span className="size-1.5 rounded-full bg-status-success" aria-hidden />
              ) : null}
              {tabLabel(id)}
              {count !== null && count > 0 ? (
                <span className={cn('ae-pill ae-pill--xs', pendingTone)}>{count}</span>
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
            onTabChange('evolve', attention.reviewCount > 0 ? 'reviews' : 'decisions')
          }
        />
      ) : null}
    </div>
  )
}
