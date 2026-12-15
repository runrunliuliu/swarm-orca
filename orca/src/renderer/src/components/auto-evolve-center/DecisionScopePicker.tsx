import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type { AutoEvolveDecisionScope } from '../../../../shared/auto-evolve-center-types'
import type { ScopeAvailability } from './auto-evolve-center-model'
import { scopeLabel } from './DecisionGroupCard'

const SCOPES: readonly AutoEvolveDecisionScope[] = ['once', 'project', 'all', 'deny']

function ScopeCard({
  selected,
  disabled,
  title,
  description,
  onSelect
}: {
  selected: boolean
  disabled: boolean
  title: string
  description: string
  onSelect: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        'flex items-start gap-2.5 rounded-md px-3 py-2.5 text-left shadow-[inset_0_0_0_1px_var(--border)] transition-colors',
        selected ? 'bg-muted/70' : 'bg-muted/30 hover:bg-muted/50',
        disabled && 'cursor-not-allowed opacity-50'
      )}
    >
      <span
        className={cn(
          'mt-0.5 size-3.5 flex-none rounded-full shadow-[inset_0_0_0_1.5px_var(--border)]',
          selected && 'shadow-[inset_0_0_0_4px_var(--foreground)]'
        )}
        aria-hidden
      />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-xs font-medium text-foreground">{title}</span>
        <span className="text-[11px] leading-snug text-muted-foreground">{description}</span>
      </span>
    </button>
  )
}

function scopeDescription(scope: AutoEvolveDecisionScope, projects: string[]): string {
  switch (scope) {
    case 'once':
      return translate(
        'auto.components.auto-evolve-center.drawer.scopeOnceDesc',
        'Resume the blocked tasks once; writes no policy.'
      )
    case 'project':
      return translate(
        'auto.components.auto-evolve-center.drawer.scopeProjectDesc',
        'Record an explicit policy for {{projects}}.',
        { projects: projects.join(', ') || '—' }
      )
    case 'all':
      return translate(
        'auto.components.auto-evolve-center.drawer.scopeAllDesc',
        'Record a policy across every currently authorized project ({{count}}).',
        { count: projects.length }
      )
    case 'deny':
      return translate(
        'auto.components.auto-evolve-center.drawer.scopeDenyDesc',
        'Forbid this option from now on; queued work is re-checked.'
      )
  }
}

/** The four-tier decision scope picker (design §8.1 fig.3): each card shows
 *  live availability computed from current runs — a scope the backend could
 *  not honor is disabled rather than silently narrowed. */
export function DecisionScopePicker({
  availability,
  scope,
  onScopeChange
}: {
  availability: ScopeAvailability
  scope: AutoEvolveDecisionScope
  onScopeChange: (scope: AutoEvolveDecisionScope) => void
}): React.JSX.Element {
  return (
    <section className="flex flex-col gap-2">
      <h4 className="text-xs font-semibold text-foreground">
        {translate('auto.components.auto-evolve-center.drawer.scopeTitle', '3. Decision scope')}
      </h4>
      <div className="grid gap-1.5 sm:grid-cols-2" role="radiogroup">
        {SCOPES.map((entry) => {
          const info = availability[entry]
          return (
            <ScopeCard
              key={entry}
              selected={scope === entry}
              disabled={!info.available}
              title={scopeLabel(entry)}
              description={scopeDescription(entry, info.projects)}
              onSelect={() => onScopeChange(entry)}
            />
          )
        })}
      </div>
    </section>
  )
}
