import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveGoalProposal,
  AutoEvolveGoalsProject
} from '../../../../shared/auto-evolve-center-types'
import type { DecisionGroup } from './auto-evolve-center-model'
import { evaluateRequestedDecision, partitionCenterItems } from './auto-evolve-center-model'
import { centerAttention } from './auto-evolve-attention-model'
import { DecisionGroupCard, decisionTypeLabel } from './DecisionGroupCard'
import { DecisionDetailSheet, type DecisionDrawerTarget } from './DecisionDetailSheet'
import { GoalsProposalCard } from './GoalsProposalCard'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

export type RequestedDecisionTarget = {
  key: string
  signature?: string
  question?: string
  openEvidence?: boolean
  refreshing: boolean
  /** Set when the navigation-triggered snapshot re-read failed; never evaluate stale data. */
  refreshFailed?: boolean
  nonce: number
}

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
  snapshot,
  detailSnapshot,
  showProjectBadges = false,
  requestedDecision = null,
  onDismissRequestedDecision,
  onOpenProposalInGoals
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  /** Unfiltered snapshot for the detail sheet so cross-project scope stays whole. */
  detailSnapshot?: AutoEvolveCenterSnapshot
  showProjectBadges?: boolean
  requestedDecision?: RequestedDecisionTarget | null
  onDismissRequestedDecision?: () => void
  /** Issue #770: jump to the Goals view with the proposal draft loaded. */
  onOpenProposalInGoals?: (proposal: AutoEvolveGoalProposal, repo: string) => void
}): React.JSX.Element {
  const { now } = model
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')
  const [drawer, setDrawer] = useState<DecisionDrawerTarget | null>(null)
  const [consumedRequestNonce, setConsumedRequestNonce] = useState<number | null>(null)
  const handledRequestNonceRef = useRef<number | null>(null)
  const matchedRequestNonceRef = useRef<number | null>(null)
  if (requestedDecision && requestedDecision.nonce !== consumedRequestNonce) {
    setConsumedRequestNonce(requestedDecision.nonce)
    if (typeFilter !== 'all') {
      setTypeFilter('all')
    }
  }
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
  const presentTypes = useMemo(() => {
    const types = new Set(groups.map((group) => group.decision.type))
    // Proposals count as the product direction bucket for the filter pills.
    if (attention.goalProposals.length > 0) {
      types.add('product')
    }
    return types
  }, [groups, attention])
  // Issue #770 (design-19): pending Goals proposals stream as product-direction
  // cards — repo-level config, independent of itemReady decision groups.
  const proposals = useMemo(() => {
    const goalsByRepo = new Map<string, AutoEvolveGoalsProject>()
    for (const project of snapshot.goals ?? []) {
      goalsByRepo.set(project.repo.replace(/^id:/, ''), project)
    }
    return attention.goalProposals
      .filter(() => typeFilter === 'all' || typeFilter === 'product')
      .map((entry) => ({
        entry,
        goalsProject: goalsByRepo.get(entry.repo.replace(/^id:/, ''))
      }))
  }, [attention, snapshot, typeFilter])

  const openDrawer = (group: DecisionGroup, choice: string | null): void => {
    // Freeze the member set at open time: a poll that adds/removes items or
    // flips a recheck flag must not silently change what confirm submits.
    setDrawer({
      group,
      ids: group.items.map((item) => item.id),
      initialChoice: choice
    })
  }

  const requestEvaluation = useMemo(() => {
    if (!requestedDecision || requestedDecision.refreshing || requestedDecision.refreshFailed) {
      return null
    }
    return evaluateRequestedDecision(groups, requestedDecision, now)
  }, [groups, now, requestedDecision])

  const handledMatchedRequest =
    !!requestedDecision &&
    requestEvaluation?.status === 'missing' &&
    matchedRequestNonceRef.current === requestedDecision.nonce

  useEffect(() => {
    if (!requestedDecision || requestedDecision.refreshing || requestedDecision.refreshFailed) {
      return
    }
    if (!requestEvaluation) {
      return
    }
    if (handledMatchedRequest) {
      onDismissRequestedDecision?.()
      return
    }
    if (handledRequestNonceRef.current === requestedDecision.nonce) {
      return
    }
    handledRequestNonceRef.current = requestedDecision.nonce
    if (requestEvaluation.status === 'matched') {
      matchedRequestNonceRef.current = requestedDecision.nonce
      if (requestedDecision.openEvidence) {
        openDrawer(requestEvaluation.group, null)
        // One-shot deep link: clear the request once consumed so closing and
        // later handling the decision do not reopen it or show a stale notice.
        onDismissRequestedDecision?.()
      } else {
        setDrawer(null)
      }
    } else {
      setDrawer(null)
    }
  }, [requestEvaluation, requestedDecision, handledMatchedRequest, onDismissRequestedDecision])

  const requestedLabel = requestedDecision?.question || requestedDecision?.key || ''
  const noticeMessage = handledMatchedRequest
    ? null
    : requestEvaluation?.status === 'missing'
      ? translate(
          'auto.components.auto-evolve-center.nav.decisionMissing',
          'The requested decision ({{label}}) has already been handled or is no longer pending. No other decision was selected.',
          { label: requestedLabel }
        )
      : requestEvaluation?.status === 'expired'
        ? translate(
            'auto.components.auto-evolve-center.nav.decisionExpired',
            'The requested decision ({{label}}) has expired and can no longer be approved.',
            { label: requestedLabel }
          )
        : requestEvaluation?.status === 'changed'
          ? translate(
              'auto.components.auto-evolve-center.nav.decisionChanged',
              'The requested decision ({{label}}) changed since you clicked it. Review the latest details before acting.',
              { label: requestedLabel }
            )
          : null

  return (
    <div className="flex min-h-0 flex-col gap-2.5" data-testid="decision-stream">
      {requestedDecision?.refreshing ? (
        <p
          role="status"
          data-testid="decision-navigation-refreshing"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          {translate(
            'auto.components.auto-evolve-center.nav.refreshingDecision',
            'Re-reading latest decision snapshot…'
          )}
        </p>
      ) : requestedDecision?.refreshFailed ? (
        <div
          role="alert"
          data-testid="decision-navigation-notice"
          data-notice-status="refresh-failed"
          className="flex items-start gap-2 rounded-md border border-status-warning-border bg-status-warning-background px-3 py-2 text-xs text-foreground"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-warning" aria-hidden />
          <span className="min-w-0 flex-1 break-words">
            {translate(
              'auto.components.auto-evolve-center.nav.refreshFailed',
              'Could not re-read the latest decision snapshot. No decision was selected; try again from the sidebar.'
            )}
          </span>
          {onDismissRequestedDecision ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={onDismissRequestedDecision}
              aria-label={translate('auto.components.auto-evolve-center.popover.close', 'Close')}
            >
              <X className="size-3.5" />
            </Button>
          ) : null}
        </div>
      ) : noticeMessage && requestEvaluation ? (
        <div
          role="alert"
          data-testid="decision-navigation-notice"
          data-notice-status={requestEvaluation.status}
          className="flex items-start gap-2 rounded-md border border-status-warning-border bg-status-warning-background px-3 py-2 text-xs text-foreground"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-warning" aria-hidden />
          <span className="min-w-0 flex-1 break-words">{noticeMessage}</span>
          {onDismissRequestedDecision ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={onDismissRequestedDecision}
              aria-label={translate('auto.components.auto-evolve-center.popover.close', 'Close')}
            >
              <X className="size-3.5" />
            </Button>
          ) : null}
        </div>
      ) : null}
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
      {proposals.map(({ entry, goalsProject }) => (
        <GoalsProposalCard
          key={entry.proposal.id}
          proposal={entry.proposal}
          repo={entry.repo}
          project={entry.project}
          goalsProject={goalsProject}
          model={model}
          onEditInGoals={
            onOpenProposalInGoals
              ? (proposal) => onOpenProposalInGoals(proposal, entry.repo)
              : undefined
          }
        />
      ))}
      {filtered.length === 0 && proposals.length === 0 ? (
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
            showProjectBadges={showProjectBadges}
            highlighted={
              requestEvaluation?.status === 'matched' && requestEvaluation.group.key === group.key
            }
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
        snapshot={detailSnapshot ?? snapshot}
        onClose={() => setDrawer(null)}
      />
    </div>
  )
}
