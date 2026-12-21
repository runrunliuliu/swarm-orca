import { useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecisionScope
} from '../../../../shared/auto-evolve-center-types'
import type { DecisionGroup } from './auto-evolve-center-model'
import {
  decisionGroupActionable,
  deniedChoices,
  formatCenterRemaining,
  formatCenterTimestamp,
  itemReady,
  partitionCenterItems,
  policyPreview,
  scopeAvailability
} from './auto-evolve-center-model'
import { decisionTypeLabel } from './DecisionGroupCard'
import { ItemChecks } from './ItemStreams'
import { DecisionScopePicker } from './DecisionScopePicker'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

export type DecisionDrawerTarget = {
  group: DecisionGroup
  /** Item ids frozen when the drawer opened; polling must never widen a submit. */
  ids: string[]
  initialChoice: string | null
}

/**
 * Decision detail + explicit-policy confirmation drawer (design §8.1 fig.3).
 * `target.ids` is frozen at open time so a polling refresh can never silently
 * widen or retarget the submission; the backend re-verifies every id anyway.
 */
export function DecisionDetailSheet({
  target,
  model,
  snapshot,
  onClose
}: {
  target: DecisionDrawerTarget | null
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  onClose: () => void
}): React.JSX.Element {
  const group = target?.group ?? null
  const liveGroup = group
    ? (partitionCenterItems(snapshot).decisionGroups.find((candidate) => candidate.key === group.key) ??
      group)
    : null
  const [choice, setChoice] = useState<string | null>(target?.initialChoice ?? null)
  const [scope, setScope] = useState<AutoEvolveDecisionScope>('once')
  const { now, pending, decide } = model

  const runs = snapshot.runs
  const availability = useMemo(
    () => (group ? scopeAvailability(group, runs, now) : null),
    [group, runs, now]
  )
  const preview = useMemo(
    () => (group ? policyPreview(group, scope, runs, now) : null),
    [group, scope, runs, now]
  )
  const denied = useMemo(
    () => (liveGroup ? deniedChoices(liveGroup, snapshot.policies, now) : new Set<string>()),
    [liveGroup, snapshot.policies, now]
  )

  if (!target || !group || !liveGroup || !availability || !preview) {
    return <Sheet open={false} onOpenChange={(open) => !open && onClose()} />
  }

  const decision = liveGroup.decision
  const expired = liveGroup.validUntil <= now
  const frozenItems = target.ids
    .map((id) => snapshot.items.find((item) => item.id === id))
    .filter((item): item is AutoEvolveCenterSnapshot['items'][number] => Boolean(item))
  const frozenReady =
    frozenItems.length === target.ids.length &&
    frozenItems.every(
      (item) => item.kind === 'decision' && item.decision?.key === group.key
    ) &&
    frozenItems.some(itemReady)
  const actionable = decisionGroupActionable(liveGroup, now) && frozenReady
  const effectiveChoice =
    choice && decision.options.includes(choice)
      ? choice
      : (decision.recommended && decision.options.includes(decision.recommended)
          ? decision.recommended
          : decision.options[0]) || null
  const scopeOk = availability[scope].available
  const busy = pending.has(`decide:${[...target.ids].sort().join(',')}`)
  const canConfirm =
    !busy &&
    actionable &&
    !expired &&
    // A stale snapshot is display-only (#392): the confirm stays disabled
    // until a successful refresh lands, matching runAction's refusal.
    !model.stale &&
    effectiveChoice !== null &&
    !denied.has(effectiveChoice) &&
    scopeOk

  const confirm = async (): Promise<void> => {
    if (!canConfirm || !effectiveChoice) {
      return
    }
    const ok = await decide(target.ids, effectiveChoice, scope)
    if (ok) {
      onClose()
    }
  }

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        className="w-full overflow-hidden sm:max-w-[620px]"
        data-testid="decision-detail-sheet"
      >
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-1.5 pr-8">
            <Badge variant="outline">{decisionTypeLabel(decision.type)}</Badge>
            <Badge variant="secondary">
              {translate(
                'auto.components.auto-evolve-center.drawer.blocked',
                'Blocking {{count}}',
                { count: target.ids.length }
              )}
            </Badge>
            {decision.reversibility ? (
              <Badge variant="outline">{decision.reversibility}</Badge>
            ) : null}
            {expired ? (
              <Badge variant="destructive">
                {translate('auto.components.auto-evolve-center.card.expired', 'Expired')}
              </Badge>
            ) : null}
          </div>
          <SheetTitle className="mt-2">{decision.question}</SheetTitle>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
            {group.repos.map((repo) => (
              <span key={repo} className="font-mono">
                {repo}
              </span>
            ))}
            <span className="tabular-nums">
              {translate(
                'auto.components.auto-evolve-center.drawer.validFor',
                'Valid for {{time}}',
                { time: formatCenterRemaining(Math.max(0, group.validUntil - now)) }
              )}
            </span>
          </div>
        </SheetHeader>

        <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
          <section className="flex flex-col gap-2">
            <h4 className="text-xs font-semibold text-foreground">
              {translate(
                'auto.components.auto-evolve-center.drawer.evidenceTitle',
                '1. Facts, evidence and pre-resume checks'
              )}
            </h4>
            <div className="flex flex-col gap-1.5 rounded-md bg-muted/30 px-3 py-2.5 text-xs">
              {decision.evidence ? <p>{decision.evidence}</p> : null}
              {decision.rollback ? (
                <p className="text-muted-foreground">
                  {translate(
                    'auto.components.auto-evolve-center.drawer.rollback',
                    'Rollback: {{value}}',
                    { value: decision.rollback }
                  )}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-1.5 pt-1">
                {(frozenItems.length > 0 ? frozenItems : group.items).map((item) => (
                  <span
                    key={item.id}
                    className="inline-flex flex-wrap items-center gap-1 rounded bg-background/60 px-1.5 py-0.5 text-xs text-muted-foreground"
                  >
                    {item.repo}
                    {item.issue ? `#${item.issue}` : ''}
                    <ItemChecks item={item} />
                    <span
                      className={cn(
                        'ml-1 inline-block size-1.5 rounded-full',
                        itemReady(item) ? 'bg-status-success' : 'bg-status-warning'
                      )}
                      title={translate(
                        'auto.components.auto-evolve-center.drawer.recheckHint',
                        'baseline / authorization / budget'
                      )}
                    />
                  </span>
                ))}
              </div>
              <p className="pt-1 text-[11px] text-muted-foreground">
                {translate(
                  'auto.components.auto-evolve-center.drawer.checksLegend',
                  'Green dot: baseline unchanged, authorization valid, budget within limits. Each task is re-verified independently before it resumes.'
                )}
              </p>
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <h4 className="text-xs font-semibold text-foreground">
              {translate(
                'auto.components.auto-evolve-center.drawer.choiceTitle',
                '2. Choose an option'
              )}
            </h4>
            <div className="flex flex-col gap-1.5" role="radiogroup">
              {decision.options.map((option) => {
                const comparison = decision.comparison?.[option]
                const selected = effectiveChoice === option
                return (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={busy}
                    onClick={() => setChoice(option)}
                    className={cn(
                      'flex flex-col gap-1 rounded-md px-3 py-2 text-left shadow-[inset_0_0_0_1px_var(--border)] transition-colors',
                      selected ? 'bg-muted/70' : 'bg-muted/30 hover:bg-muted/50',
                      busy && 'opacity-60'
                    )}
                  >
                    <span className="flex items-center gap-2 text-xs font-medium text-foreground">
                      <span
                        className={cn(
                          'size-3 flex-none rounded-full shadow-[inset_0_0_0_1.5px_var(--border)]',
                          selected && 'shadow-[inset_0_0_0_4px_var(--foreground)]'
                        )}
                        aria-hidden
                      />
                      {option}
                      {option === decision.recommended ? (
                        <Badge variant="secondary">
                          {translate('auto.components.auto-evolve-center.card.recommended', 'Rec.')}
                        </Badge>
                      ) : null}
                      {denied.has(option) ? (
                        <Badge variant="destructive">
                          {translate(
                            'auto.components.auto-evolve-center.drawer.deniedBadge',
                            'Denied by policy'
                          )}
                        </Badge>
                      ) : null}
                    </span>
                    {comparison ? (
                      <span className="pl-5 text-[11px] leading-snug text-muted-foreground">
                        {[
                          comparison.benefit &&
                            translate(
                              'auto.components.auto-evolve-center.card.benefit',
                              'Benefit: {{value}}',
                              { value: comparison.benefit }
                            ),
                          comparison.cost &&
                            translate(
                              'auto.components.auto-evolve-center.card.cost',
                              'Cost: {{value}}',
                              { value: comparison.cost }
                            ),
                          comparison.risk &&
                            translate(
                              'auto.components.auto-evolve-center.card.risk',
                              'Risk: {{value}}',
                              { value: comparison.risk }
                            )
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          </section>

          <DecisionScopePicker
            availability={availability}
            scope={scope}
            onScopeChange={setScope}
          />

          {scope !== 'once' ? (
            <section className="flex flex-col gap-2">
              <h4 className="text-xs font-semibold text-foreground">
                {scope === 'deny'
                  ? translate(
                      'auto.components.auto-evolve-center.drawer.denyPreviewTitle',
                      '4. Deny-rule preview (recorded on confirm)'
                    )
                  : translate(
                      'auto.components.auto-evolve-center.drawer.policyPreviewTitle',
                      '4. Explicit policy preview (effective on confirm)'
                    )}
              </h4>
              <dl className="flex flex-col gap-1.5 rounded-md bg-muted/30 px-3 py-2.5 text-xs">
                <div className="flex gap-2">
                  <dt className="w-20 flex-none text-muted-foreground">
                    {translate('auto.components.auto-evolve-center.drawer.matchCondition', 'Match')}
                  </dt>
                  <dd className="min-w-0">
                    {decision.question} · {effectiveChoice ?? '—'}
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 flex-none text-muted-foreground">
                    {translate(
                      'auto.components.auto-evolve-center.drawer.applicableProjects',
                      'Projects'
                    )}
                  </dt>
                  <dd className="min-w-0 font-mono">{preview.projects.join(', ') || '—'}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 flex-none text-muted-foreground">
                    {translate('auto.components.auto-evolve-center.drawer.allowedAction', 'Action')}
                  </dt>
                  <dd className="min-w-0">
                    {scope === 'deny'
                      ? translate(
                          'auto.components.auto-evolve-center.drawer.denyAction',
                          'Forbid this option; queued work is re-checked.'
                        )
                      : translate(
                          'auto.components.auto-evolve-center.drawer.policyAction',
                          'Apply “{{choice}}” after re-checking authorization, slots and budget.',
                          { choice: effectiveChoice ?? '—' }
                        )}
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-20 flex-none text-muted-foreground">
                    {translate('auto.components.auto-evolve-center.drawer.expiry', 'Expires')}
                  </dt>
                  <dd className="min-w-0 tabular-nums">
                    {preview.expiresAt !== null ? formatCenterTimestamp(preview.expiresAt) : '—'}
                  </dd>
                </div>
              </dl>
              <p className="text-xs text-muted-foreground">
                {translate(
                  'auto.components.auto-evolve-center.runStrip.exceptions',
                  'Does not apply after a baseline change, pause, authorization change or budget overrun.'
                )}
              </p>
            </section>
          ) : null}

          <p className="rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-[11px] leading-snug text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.drawer.boundary',
              'Boundary: confirming resumes the original stage only — it never triggers a second create and never approves migration, merge or deploy on its own. No response is not consent.'
            )}
          </p>
        </div>

        <footer className="flex items-center gap-2 border-t border-border/60 px-5 py-3">
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
            {translate('auto.components.auto-evolve-center.drawer.cancel', 'Cancel')}
          </Button>
          <div className="ml-auto flex items-center gap-2">
            {!actionable && !expired ? (
              <span className="text-[11px] text-muted-foreground">
                {translate(
                  'auto.components.auto-evolve-center.drawer.notReadyHint',
                  'Pre-resume recheck has not passed for any affected task.'
                )}
              </span>
            ) : null}
            <Button size="sm" disabled={!canConfirm} onClick={() => void confirm()}>
              {busy
                ? translate('auto.components.auto-evolve-center.drawer.confirming', 'Confirming…')
                : scope === 'once'
                  ? translate(
                      'auto.components.auto-evolve-center.drawer.confirmOnce',
                      'Confirm decision'
                    )
                  : translate(
                      'auto.components.auto-evolve-center.drawer.confirmPolicy',
                      'Confirm and save policy'
                    )}
            </Button>
          </div>
        </footer>
      </SheetContent>
    </Sheet>
  )
}
