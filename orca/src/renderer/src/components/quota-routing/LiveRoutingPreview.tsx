import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type {
  CandidateScoreBreakdown,
  RankedCandidate,
  RoutingDecisionSnapshot,
  TaskTier
} from '../../../../shared/agent-quota-routing-types'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import { Button } from '../ui/button'
import { SegmentedControl } from './SegmentedControl'
import { QuotaChip } from './QuotaChip'
import { formatRemainingDuration, formatWindowLabel } from './pool-quota-format'

function taskTierOptions(): { value: TaskTier; label: string }[] {
  return [
    {
      value: 'light',
      label: translate('auto.components.quota-routing.LiveRoutingPreview.tier.light', 'Light')
    },
    {
      value: 'standard',
      label: translate('auto.components.quota-routing.LiveRoutingPreview.tier.standard', 'Standard')
    },
    {
      value: 'heavy',
      label: translate('auto.components.quota-routing.LiveRoutingPreview.tier.heavy', 'Heavy')
    }
  ]
}

const BREAKDOWN_KEYS = [
  'costTierScore',
  'headroomScore',
  'taskAffinityScore',
  'resetFitBonus',
  'resetUrgencyBonus',
  'pacePenalty',
  'inFlightPenalty',
  'softBudgetOverrunPenalty',
  'healthPenalty',
  'uncertaintyPenalty'
] as const satisfies readonly Exclude<
  keyof CandidateScoreBreakdown,
  'totalScore' | 'quantizedScore'
>[]

function breakdownLabels(): Record<(typeof BREAKDOWN_KEYS)[number], string> {
  return {
    costTierScore: translate(
      'auto.components.quota-routing.LiveRoutingPreview.breakdownTier',
      'Tier'
    ),
    headroomScore: translate(
      'auto.components.quota-routing.LiveRoutingPreview.breakdownHeadroom',
      'Headroom'
    ),
    taskAffinityScore: translate(
      'auto.components.quota-routing.LiveRoutingPreview.breakdownAffinity',
      'Affinity'
    ),
    resetFitBonus: translate(
      'auto.components.quota-routing.LiveRoutingPreview.breakdownResetFit',
      'Reset fit'
    ),
    resetUrgencyBonus: translate(
      'auto.components.quota-routing.LiveRoutingPreview.breakdownUrgency',
      'Urgency'
    ),
    pacePenalty: translate(
      'auto.components.quota-routing.LiveRoutingPreview.breakdownPace',
      'Pace'
    ),
    inFlightPenalty: translate(
      'auto.components.quota-routing.LiveRoutingPreview.breakdownInFlight',
      'In flight'
    ),
    softBudgetOverrunPenalty: translate(
      'auto.components.quota-routing.LiveRoutingPreview.breakdownBudget',
      'Budget'
    ),
    healthPenalty: translate(
      'auto.components.quota-routing.LiveRoutingPreview.breakdownErrors',
      'Errors'
    ),
    uncertaintyPenalty: translate(
      'auto.components.quota-routing.LiveRoutingPreview.breakdownUncertainty',
      'Uncertainty'
    )
  }
}

export function formatScore(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function breakdownParts(breakdown: CandidateScoreBreakdown): { label: string; value: number }[] {
  const labels = breakdownLabels()
  const keys = BREAKDOWN_KEYS.filter(
    (key) => key === 'taskAffinityScore' || (breakdown[key] ?? 0) !== 0
  )
  return keys.map((key) => ({
    label: labels[key],
    value: key.endsWith('Penalty') ? -(breakdown[key] ?? 0) : (breakdown[key] ?? 0)
  }))
}

function priorityLabel({ priority }: RankedCandidate, now: number): string | null {
  if (!priority) {
    return null
  }
  if (priority.level !== 'P0') {
    return priority.level === 'P1'
      ? translate('auto.components.quota-routing.LiveRoutingPreview.accelerate', 'P1 Accelerate')
      : translate('auto.components.quota-routing.LiveRoutingPreview.normal', 'P2 Normal')
  }
  return translate(
    'auto.components.quota-routing.LiveRoutingPreview.rescue',
    'P0 Rescue · {{window}} resets in {{time}} · {{left}}% effective quota left · Earliest reset takes priority over score',
    {
      window: formatWindowLabel(priority.windowMinutes),
      time: formatRemainingDuration(priority.resetsAt - now),
      left: formatScore(priority.effectiveRemainingPercent)
    }
  )
}

export function LiveRoutingPreview({
  now,
  decision,
  loading,
  taskTier,
  onTaskTierChange
}: {
  now: number
  decision: RoutingDecisionSnapshot | null
  loading: boolean
  taskTier: TaskTier
  onTaskTierChange: (tier: TaskTier) => void
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const ranked = decision?.rankedCandidates ?? []
  const top =
    decision?.selectedCandidateId != null
      ? (ranked.find((entry) => entry.candidateId === decision.selectedCandidateId) ?? null)
      : null
  const parts = top?.breakdown ? breakdownParts(top.breakdown) : []

  return (
    <section
      className="rounded-xl border border-border bg-card p-3.5 text-card-foreground"
      data-testid="live-routing-preview"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <h2 className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
            {translate(
              'auto.components.quota-routing.LiveRoutingPreview.title',
              'Live Routing Preview'
            )}
          </h2>
          <SegmentedControl
            label={translate(
              'auto.components.quota-routing.LiveRoutingPreview.taskTier',
              'Task tier'
            )}
            value={taskTier}
            onChange={onTaskTierChange}
            options={taskTierOptions()}
          />
        </div>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded
            ? translate(
                'auto.components.quota-routing.LiveRoutingPreview.hideCandidates',
                'Hide candidates'
              )
            : translate(
                'auto.components.quota-routing.LiveRoutingPreview.showCandidates',
                'All {{value0}} candidates',
                { value0: ranked.length }
              )}
          <ChevronDown className={cn('size-3 transition-transform', expanded && 'rotate-180')} />
        </Button>
      </div>

      <div className="mt-2 min-h-6" data-testid="recommended-row">
        {loading && !decision ? (
          <p className="text-xs text-muted-foreground">
            {translate(
              'auto.components.quota-routing.LiveRoutingPreview.loading',
              'Ranking candidates…'
            )}
          </p>
        ) : top ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="font-medium text-foreground">
              {translate(
                'auto.components.quota-routing.LiveRoutingPreview.recommended',
                'Recommended'
              )}
              : <span className="font-mono">{top.candidateId}</span>
            </span>
            <span className="text-muted-foreground">
              {top.profile}
              {top.modelId ? ` (${top.modelId})` : ''} · {top.poolId}
            </span>
            <QuotaChip tone="success">
              {translate('auto.components.quota-routing.LiveRoutingPreview.eligible', 'Eligible')} ·{' '}
              {translate(
                'auto.components.quota-routing.LiveRoutingPreview.score',
                'Score {{value0}}',
                {
                  value0: formatScore(top.breakdown?.totalScore ?? 0)
                }
              )}
            </QuotaChip>
            {parts.map((part) => (
              <span
                key={part.label}
                className={cn(
                  'text-[11px]',
                  part.value > 0 ? 'text-muted-foreground' : 'text-status-warning'
                )}
              >
                {part.label} {part.value >= 0 ? '+' : '−'}
                {formatScore(Math.abs(part.value))}
              </span>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {ranked.length === 0
              ? translate(
                  'auto.components.quota-routing.LiveRoutingPreview.noCandidates',
                  'No candidates are configured.'
                )
              : translate(
                  'auto.components.quota-routing.LiveRoutingPreview.noneEligible',
                  'No candidate is eligible for this task tier.'
                )}
          </p>
        )}
        {top?.priority ? <p className="mt-1 text-xs">{priorityLabel(top, now)}</p> : null}
        {top ? <p className="mt-0.5 text-[11px] text-muted-foreground">{top.summary}</p> : null}
      </div>

      {expanded ? (
        <table
          className="mt-3 w-full border-collapse text-left text-[11px]"
          data-testid="candidate-ranking"
        >
          <thead className="text-muted-foreground">
            <tr className="border-b border-border">
              <th className="py-1 pr-2 font-medium">#</th>
              <th className="py-1 pr-2 font-medium">
                {translate(
                  'auto.components.quota-routing.LiveRoutingPreview.columnCandidate',
                  'Candidate'
                )}
              </th>
              <th className="py-1 pr-2 font-medium">
                {translate('auto.components.quota-routing.LiveRoutingPreview.columnPool', 'Pool')}
              </th>
              <th className="py-1 pr-2 text-right font-medium">
                {translate('auto.components.quota-routing.LiveRoutingPreview.columnScore', 'Score')}
              </th>
              <th className="py-1 font-medium">
                {translate(
                  'auto.components.quota-routing.LiveRoutingPreview.columnStatus',
                  'Status'
                )}
              </th>
            </tr>
          </thead>
          <tbody>
            {ranked.map((entry: RankedCandidate, index) => (
              <tr key={entry.candidateId} className="border-b border-border/60 last:border-b-0">
                <td className="py-1 pr-2 text-muted-foreground">{index + 1}</td>
                <td className="py-1 pr-2 font-mono text-foreground">
                  {entry.candidateId}
                  {entry.modelId ? (
                    <span className="text-muted-foreground"> · {entry.modelId}</span>
                  ) : null}
                </td>
                <td className="py-1 pr-2 text-muted-foreground">{entry.poolId}</td>
                <td className="py-1 pr-2 text-right text-muted-foreground">
                  {entry.breakdown ? formatScore(entry.breakdown.totalScore) : '—'}
                </td>
                <td
                  className={cn(
                    'py-1',
                    entry.eligible ? 'text-status-success' : 'text-status-warning'
                  )}
                >
                  {entry.eligible
                    ? (entry.priority?.level ??
                      translate(
                        'auto.components.quota-routing.LiveRoutingPreview.eligible',
                        'Eligible'
                      ))
                    : entry.summary}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  )
}
