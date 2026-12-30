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
  isDecisionOptionSubmittable,
  isDecisionScopeLockedToOnce,
  isPermissionDecision,
  itemReady,
  partitionCenterItems,
  policyPreview,
  scopeAvailability
} from './auto-evolve-center-model'
import { decisionOptionLabel } from './auto-evolve-center-labels'
import { decisionTypeLabel } from './DecisionGroupCard'
import { ItemChecks } from './ItemStreams'
import { DecisionScopePicker } from './DecisionScopePicker'
import { PermissionDecisionContextCard } from './PermissionDecisionContextCard'
import { DecisionResumeBlockers } from './DecisionResumeBlockers'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

export type DecisionDrawerTarget = {
  group: DecisionGroup
  /** Item ids frozen when the drawer opened; polling must never widen a submit. */
  ids: string[]
  initialChoice: string | null
}

/** Why the frozen selection can no longer be submitted, in user-facing order:
 *  gone (handled elsewhere or replaced), expired, drifted member set, or a
 *  failed pre-resume recheck. `null` means the submit may proceed. */
type DecisionBlockReason = 'handled' | 'expired' | 'changed' | 'not_ready'

function blockReasonText(reason: DecisionBlockReason): string {
  switch (reason) {
    case 'handled':
      return translate(
        'auto.components.auto-evolve-center.drawer.blockHandled',
        'This decision is no longer pending — it may have been handled in another window or replaced.'
      )
    case 'expired':
      return translate(
        'auto.components.auto-evolve-center.drawer.blockExpired',
        'This decision has expired and can no longer be confirmed.'
      )
    case 'changed':
      return translate(
        'auto.components.auto-evolve-center.drawer.blockChanged',
        'The affected tasks changed since this view opened. Close and review the latest state before confirming.'
      )
    case 'not_ready':
      return translate(
        'auto.components.auto-evolve-center.drawer.notReadyHint',
        'Pre-resume recheck has not passed for any affected task.'
      )
  }
}

function outcomeLabel(verdict: string): string {
  switch (verdict) {
    case 'applied':
      return translate('auto.components.auto-evolve-center.drawer.outcome.applied', 'Resumed')
    case 'missing':
      return translate(
        'auto.components.auto-evolve-center.drawer.outcome.missing',
        'No longer pending'
      )
    case 'changed':
      return translate(
        'auto.components.auto-evolve-center.drawer.outcome.changed',
        'Changed since review'
      )
    case 'handled':
      return translate(
        'auto.components.auto-evolve-center.drawer.outcome.handled',
        'Already handled elsewhere'
      )
    case 'recheck_failed':
      return translate(
        'auto.components.auto-evolve-center.drawer.outcome.recheckFailed',
        'Pre-resume recheck failed'
      )
    case 'expired':
      return translate(
        'auto.components.auto-evolve-center.drawer.outcome.expired',
        'Expired before apply'
      )
    case 'policy_changed':
      return translate(
        'auto.components.auto-evolve-center.drawer.outcome.policyChanged',
        'Matching policy changed'
      )
    case 'apply_failed':
      return translate(
        'auto.components.auto-evolve-center.drawer.outcome.applyFailed',
        'Backend refused the resume'
      )
    default:
      return verdict
  }
}

function formatOptionComparison(
  comparison: { benefit: string; cost: string; risk: string } | undefined
): string {
  if (!comparison) {
    return ''
  }
  return [
    comparison.benefit &&
      translate('auto.components.auto-evolve-center.card.benefit', 'Benefit: {{value}}', {
        value: comparison.benefit
      }),
    comparison.cost &&
      translate('auto.components.auto-evolve-center.card.cost', 'Cost: {{value}}', {
        value: comparison.cost
      }),
    comparison.risk &&
      translate('auto.components.auto-evolve-center.card.risk', 'Risk: {{value}}', {
        value: comparison.risk
      })
  ]
    .filter(Boolean)
    .join(' · ')
}

type DecisionSubmitResult = {
  choice: string
  rows: { id: string; label: string; verdict: string }[]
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
  focusReturnRef,
  onClose
}: {
  target: DecisionDrawerTarget | null
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  focusReturnRef?: React.RefObject<HTMLElement | null>
  onClose: () => void
}): React.JSX.Element {
  const group = target?.group ?? null
  const foundGroup = group
    ? (partitionCenterItems(snapshot).decisionGroups.find(
        (candidate) => candidate.key === group.key
      ) ?? null)
    : null
  // Display falls back to the frozen group so an already-handled decision still
  // shows what the user was looking at; `foundGroup === null` is what blocks
  // a stale submit, never the fallback.
  const liveGroup = foundGroup ?? group
  const [choice, setChoice] = useState<string | null>(target?.initialChoice ?? null)
  const [scope, setScope] = useState<AutoEvolveDecisionScope>('once')
  const [result, setResult] = useState<DecisionSubmitResult | null>(null)
  const { now, pending, decide, takeover } = model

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
  const isPermission = isPermissionDecision(decision)
  const scopeLocked = isDecisionScopeLockedToOnce(decision)
  const effectiveScope: AutoEvolveDecisionScope = scopeLocked ? 'once' : scope
  const submittableOptions = decision.options.filter((option) =>
    isDecisionOptionSubmittable(decision, option)
  )
  const nonSubmittableOptions = decision.options.filter(
    (option) => !isDecisionOptionSubmittable(decision, option)
  )
  const expired = liveGroup.validUntil <= now
  const frozenItems = target.ids
    .map((id) => snapshot.items.find((item) => item.id === id))
    .filter((item): item is AutoEvolveCenterSnapshot['items'][number] => Boolean(item))
  // Split presence from readiness: a member that vanished or changed kind is
  // version drift ('changed'), while members still pending but failing the
  // recheck are 'not_ready'.
  const frozenPresent =
    frozenItems.length === target.ids.length &&
    frozenItems.every(
      (item) => item.kind === 'decision' && item.decision?.key === group.key
    )
  const frozenSomeReady = frozenPresent && frozenItems.some(itemReady)
  // Frozen members carry the backend's resume blockers (#719); fall back to
  // the live group only while the frozen set has not resolved yet.
  const blockerSource = frozenItems.length > 0 ? frozenItems : group.items
  const blockReason: DecisionBlockReason | null = !foundGroup
    ? 'handled'
    : foundGroup.validUntil <= now
      ? 'expired'
      : !frozenPresent
        ? 'changed'
        : !decisionGroupActionable(foundGroup, now) || !frozenSomeReady
          ? 'not_ready'
          : null
  // The recommendation is a marker only: nothing is preselected, so the user
  // must pick an option explicitly before the confirm button enables.
  const effectiveChoice =
    choice && submittableOptions.includes(choice) ? choice : null
  const scopeOk = availability[effectiveScope].available
  const busy = pending.has(`decide:${[...target.ids].sort().join(',')}`)
  const canConfirm =
    result === null &&
    !busy &&
    blockReason === null &&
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
    const labels = new Map(
      frozenItems.map((item) => [
        item.id,
        `${item.repo}${item.issue ? `#${item.issue}` : ''} ${item.title}`.trim()
      ])
    )
    const outcome = await decide(target.ids, effectiveChoice, effectiveScope)
    if (!outcome) {
      return
    }
    const failed = outcome.reported
      ? target.ids.filter((id) => outcome.outcomes[id] !== 'applied')
      : []
    if (!outcome.reported || failed.length === 0) {
      onClose()
      return
    }
    // Partial application: keep the drawer open on the per-item receipt; the
    // refreshed snapshot already shows the failed members as still pending.
    setResult({
      choice: effectiveChoice,
      rows: target.ids.map((id) => ({
        id,
        label: labels.get(id) ?? id,
        verdict: outcome.outcomes[id] ?? 'unknown'
      }))
    })
  }

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        className="w-full overflow-hidden sm:max-w-[620px]"
        data-testid="decision-detail-sheet"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          focusReturnRef?.current?.focus()
        }}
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
          {isPermission ? (
            <PermissionDecisionContextCard
              decision={decision}
              primaryItem={frozenItems[0] ?? group.items[0] ?? null}
              onOpenTerminal={onClose}
            />
          ) : null}

          <section className="flex flex-col gap-2">
            <h4 className="text-xs font-semibold text-foreground">
              {translate(
                'auto.components.auto-evolve-center.drawer.evidenceTitle',
                '1. Facts, evidence and pre-resume checks'
              )}
            </h4>
            <div className="flex flex-col gap-1.5 rounded-md bg-muted/30 px-3 py-2.5 text-xs">
              <dl className="flex flex-col gap-1.5">
                <div className="flex gap-2">
                  <dt className="w-16 flex-none text-muted-foreground">
                    {translate(
                      'auto.components.auto-evolve-center.drawer.evidenceLabel',
                      'Evidence'
                    )}
                  </dt>
                  <dd className="min-w-0">
                    {decision.evidence ||
                      translate(
                        'auto.components.auto-evolve-center.drawer.notProvided',
                        'Not provided'
                      )}
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-16 flex-none text-muted-foreground">
                    {translate(
                      'auto.components.auto-evolve-center.drawer.rollbackLabel',
                      'Rollback'
                    )}
                  </dt>
                  <dd className="min-w-0">
                    {decision.rollback ||
                      translate(
                        'auto.components.auto-evolve-center.drawer.notProvided',
                        'Not provided'
                      )}
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="w-16 flex-none text-muted-foreground">
                    {translate(
                      'auto.components.auto-evolve-center.drawer.consequenceLabel',
                      'If unanswered'
                    )}
                  </dt>
                  <dd className="min-w-0">
                    {decision.consequence ||
                      translate(
                        'auto.components.auto-evolve-center.drawer.expiryDefault',
                        'The request lapses at the deadline; blocked tasks stay blocked and nothing is approved automatically.'
                      )}
                  </dd>
                </div>
              </dl>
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

          <DecisionResumeBlockers
            items={blockerSource}
            pending={pending}
            disabled={busy}
            stale={model.stale}
            takeover={takeover}
            onClose={onClose}
          />

          {result ? (
            <section className="flex flex-col gap-2" data-testid="decision-result">
              <h4 className="text-xs font-semibold text-foreground">
                {translate(
                  'auto.components.auto-evolve-center.drawer.resultTitle',
                  'Submit result — {{applied}} of {{total}} resumed',
                  {
                    applied: result.rows.filter((row) => row.verdict === 'applied').length,
                    total: result.rows.length
                  }
                )}
              </h4>
              <div className="flex flex-col gap-1.5 rounded-md bg-muted/30 px-3 py-2.5 text-xs">
                <p className="text-muted-foreground">
                  {translate(
                    'auto.components.auto-evolve-center.drawer.resultNote',
                    'Choice “{{choice}}” was submitted once. Items that failed stay pending with their reason and were re-read; nothing is retried automatically.',
                    { choice: result.choice }
                  )}
                </p>
                <ul className="flex flex-col gap-1">
                  {result.rows.map((row) => (
                    <li key={row.id} className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-foreground/90">
                        {row.label}
                      </span>
                      <Badge
                        variant={row.verdict === 'applied' ? 'secondary' : 'destructive'}
                      >
                        {outcomeLabel(row.verdict)}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          ) : (
            <>
          <section className="flex flex-col gap-2">
            <h4 className="text-xs font-semibold text-foreground">
              {translate(
                'auto.components.auto-evolve-center.drawer.choiceTitle',
                '2. Choose an option'
              )}
            </h4>
            <div className="flex flex-col gap-1.5" role="radiogroup">
              {submittableOptions.map((option) => {
                const comparisonText = formatOptionComparison(decision.comparison?.[option])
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
                      {decisionOptionLabel(decision.type, option)}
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
                    {comparisonText ? (
                      <span className="pl-5 text-[11px] leading-snug text-muted-foreground">
                        {comparisonText}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
            {nonSubmittableOptions.map((option) => {
              const comparisonText = formatOptionComparison(decision.comparison?.[option])
              return (
                <div
                  key={option}
                  data-testid="decision-option-note"
                  data-option={option}
                  className="flex flex-col gap-1 rounded-md border border-dashed border-border/80 bg-muted/20 px-3 py-2 text-left"
                >
                  <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                    {decisionOptionLabel(decision.type, option)}
                    <Badge variant="outline">
                      {translate(
                        'auto.components.auto-evolve-center.permission.notSubmittable',
                        'Not submittable'
                      )}
                    </Badge>
                  </span>
                  {comparisonText ? (
                    <span className="text-[11px] leading-snug text-muted-foreground">
                      {comparisonText}
                    </span>
                  ) : null}
                  <span className="text-[11px] text-muted-foreground">
                    {translate(
                      'auto.components.auto-evolve-center.permission.keepWaitingHint',
                      'Informational only — close this drawer to handle later; the decision stays pending.'
                    )}
                  </span>
                </div>
              )
            })}
          </section>

          {scopeLocked ? null : (
            <DecisionScopePicker
              availability={availability}
              scope={effectiveScope}
              onScopeChange={setScope}
            />
          )}

          {!scopeLocked && effectiveScope !== 'once' ? (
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
            </>
          )}
        </div>

        <footer className="flex items-center gap-2 border-t border-border/60 px-5 py-3">
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
            {translate('auto.components.auto-evolve-center.drawer.cancel', 'Cancel')}
          </Button>
          <div className="ml-auto flex items-center gap-2">
            {blockReason && !result ? (
              <span className="text-[11px] text-muted-foreground">
                {blockReasonText(blockReason)}
              </span>
            ) : null}
            <Button size="sm" disabled={!canConfirm} onClick={() => void confirm()}>
              {busy
                ? translate('auto.components.auto-evolve-center.drawer.confirming', 'Confirming…')
                : isPermission
                  ? translate(
                      'auto.components.auto-evolve-center.permission.confirmContinue',
                      'Confirm and continue'
                    )
                  : effectiveScope === 'once'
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
