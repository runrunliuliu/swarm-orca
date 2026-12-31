import { useState } from 'react'
import Markdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterStream } from './auto-evolve-center-tabs'
import {
  formatCenterAge,
  formatCenterDuration,
  itemProject,
  itemTaskFlowMerged
} from './auto-evolve-center-model'
import {
  deliveryQueueBucketLabel,
  itemStatusLabel,
  taskFlowReasonLabel
} from './auto-evolve-center-labels'
import { AutoEvolveDeliverEntry } from './AutoEvolveDeliverEntry'
import { ProjectBadge } from './ProjectBadge'

const IN_FLIGHT_STATES = new Set([
  'Starting',
  'Running',
  'Validating',
  'Eligible',
  'Candidate',
  'Reserved'
])
const ABNORMAL_STATES = new Set(['Failed', 'Rejected', 'Blocked'])

/** Matches `centerRunBuckets`: live work or queued attempts, never merged items. */
export function isOverviewInFlightItem(
  item: Pick<AutoEvolveItem, 'state' | 'merged' | 'taskFlow'>
): boolean {
  return !itemTaskFlowMerged(item) && IN_FLIGHT_STATES.has(item.state)
}

/** Matches `reportKpis` and `overviewDeliveryMetric`. */
export function isOverviewDeliveredItem(
  item: Pick<AutoEvolveItem, 'state' | 'merged' | 'taskFlow'>
): boolean {
  return itemTaskFlowMerged(item) || item.state === 'Accepted'
}

/** Active failures or blocked deliveries; merged historical failures stay delivered. */
export function isOverviewAbnormalItem(
  item: Pick<AutoEvolveItem, 'state' | 'merged' | 'taskFlow' | 'deliveryQueue'>
): boolean {
  if (itemTaskFlowMerged(item)) {
    return false
  }
  if (item.taskFlow) {
    return item.taskFlow.state === 'failed'
  }
  return ABNORMAL_STATES.has(item.state) || item.deliveryQueue?.bucket === 'blocked'
}

function safeWebUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null
  }
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

function prLinkLabel(url: string): string {
  const match = /\/pulls?\/(\d+)(?:[/?#]|$)/.exec(url)
  return match ? `PR #${match[1]}` : translate('auto.components.auto-evolve-center.delivery.viewPr', 'PR')
}

type StatusTone = 'green' | 'blue' | 'red' | 'amber' | 'muted'

function statusTone(item: AutoEvolveItem): StatusTone {
  if (isOverviewDeliveredItem(item)) {
    return 'green'
  }
  if (
    isOverviewInFlightItem(item) ||
    item.taskFlow?.state === 'pending_review' ||
    item.state === 'ReadyForReview'
  ) {
    return 'blue'
  }
  if (item.state === 'NeedsDecision') {
    return 'amber'
  }
  if (isOverviewAbnormalItem(item)) {
    return 'red'
  }
  return 'muted'
}

function statusDotClass(tone: StatusTone): string {
  switch (tone) {
    case 'green':
      return 'bg-status-success'
    case 'blue':
      return 'bg-[var(--ae-info)]'
    case 'amber':
      return 'bg-status-warning'
    case 'red':
      return 'bg-destructive'
    case 'muted':
      return 'bg-muted-foreground/50'
  }
}

function statusTextClass(tone: StatusTone): string {
  switch (tone) {
    case 'green':
      return '[color:var(--status-success)]'
    case 'blue':
      return '[color:var(--ae-info)]'
    case 'amber':
      return '[color:var(--ae-warning-text)]'
    case 'red':
      return 'text-destructive'
    case 'muted':
      return 'text-muted-foreground'
  }
}

function modelLabel(item: AutoEvolveItem): string {
  const agent = item.agent || ''
  const model = item.modelId || ''
  if (agent && model) {
    return `${agent}:${model}`
  }
  return agent || model || '—'
}

/**
 * Fixed 4-column overview run row (issue #758, design-14):
 * - col 1 (88px): status dot + label
 * - col 2 (1fr): `#issue` + title / summary · project (failed summary expandable)
 * - col 3 (172px): `agent:modelId` + `poolId`
 * - col 4 (86px): PR link or age + duration (or shared Deliver/action entry)
 */
export function CenterRunRow({
  item,
  now,
  onOpenStream,
  showProjectBadge = false
}: {
  item: AutoEvolveItem
  now: number
  onOpenStream: (stream: AutoEvolveCenterStream) => void
  showProjectBadge?: boolean
}): React.JSX.Element {
  const [reasonExpanded, setReasonExpanded] = useState(false)
  const activityAt = item.activityAt ?? item.startedAt ?? null
  const taskFlowMerged = item.taskFlow?.state === 'merged'
  const merged = itemTaskFlowMerged(item)
  const inFlight = isOverviewInFlightItem(item)
  const abnormal = isOverviewAbnormalItem(item)
  const tone = statusTone(item)
  const action =
    item.kind === 'review'
      ? { stream: 'reviews' as const, key: 'review' }
      : item.kind === 'decision'
        ? { stream: 'decisions' as const, key: 'decide' }
        : null

  const statusLabel =
    item.kind === 'delivery' && item.merged == null && !taskFlowMerged
      ? item.deliveryQueue
        ? // AD6 (issue #701): the queue bucket names the live stage so
          // Overview agrees with the DeliveryStream projection.
          deliveryQueueBucketLabel(item.deliveryQueue.bucket)
        : translate(
            'auto.components.auto-evolve-center.delivery.acceptedPending',
            'Accepted · awaiting delivery'
          )
      : merged && !item.taskFlow
        ? translate('auto.components.auto-evolve-center.overview.merged', 'Merged')
        : itemStatusLabel(item)

  const summary = item.taskFlow
    ? item.taskFlow.reason
      ? taskFlowReasonLabel(item.taskFlow.reason)
      : null
    : item.reason || null

  const project = itemProject(item)
  const age = activityAt !== null ? formatCenterAge(activityAt, now) : null
  const duration =
    item.durationMs !== null && item.durationMs !== undefined
      ? formatCenterDuration(item.durationMs)
      : null
  const prUrl = merged
    ? safeWebUrl(item.mergePrUrl) ?? safeWebUrl(item.taskFlow?.prUrl)
    : null
  const showDeliveryEntry = item.kind === 'delivery' && !merged
  const hasInteractiveRight = showDeliveryEntry || action !== null

  return (
    <li
      data-testid="overview-run-row"
      className={cn(
        'ae-overview-run-row',
        inFlight && 'ae-overview-run-row--live',
        abnormal && 'ae-overview-run-row--failed',
        hasInteractiveRight && 'ae-overview-run-row--action'
      )}
    >
      <span
        className={cn('ae-overview-col-status', statusTextClass(tone))}
        title={statusLabel}
      >
        <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(tone))} aria-hidden />
        <span className="truncate">{statusLabel}</span>
      </span>

      <div className="ae-overview-col-main">
        <div className="ae-overview-row-line1">
          {showProjectBadge ? (
            <ProjectBadge repo={item.repo} project={item.project} compact />
          ) : null}
          <span className="ae-overview-issue-id font-mono">
            {item.issue ? `#${item.issue}` : project}
          </span>
          <span className="ae-overview-row-title" title={item.title}>
            {item.title}
          </span>
        </div>
        <div className="ae-overview-row-line2">
          {summary ? (
            abnormal ? (
              <button
                type="button"
                className="ae-overview-summary-toggle text-destructive"
                aria-expanded={reasonExpanded}
                onClick={() => setReasonExpanded((open) => !open)}
                title={summary}
              >
                {summary}
              </button>
            ) : (
              <span className="ae-overview-row-summary" title={summary}>
                {summary}
              </span>
            )
          ) : null}
          {project && !showProjectBadge ? (
            <>
              {summary ? <span className="ae-overview-sep" aria-hidden>·</span> : null}
              <span className="ae-overview-repo-tag">{project}</span>
            </>
          ) : null}
        </div>
        {abnormal && summary && reasonExpanded ? (
          <p
            className="ae-overview-reason-expanded"
            data-testid="overview-row-expanded-reason"
          >
            {summary}
          </p>
        ) : null}
      </div>

      <div className="ae-overview-col-model font-mono">
        <span className="ae-overview-model-name" title={modelLabel(item)}>
          {modelLabel(item)}
        </span>
        {item.poolId ? (
          <span className="ae-overview-pool-name" title={item.poolId}>
            {item.poolId}
          </span>
        ) : null}
      </div>

      <div className="ae-overview-col-meta tabular-nums">
        {showDeliveryEntry ? (
          // Issue #332: the overview row carries the same shared Deliver entry
          // and merge state as the reviews column.
          <AutoEvolveDeliverEntry item={item} />
        ) : action ? (
          <Button
            size="xs"
            variant={action.key === 'review' ? 'default' : 'secondary'}
            onClick={() => onOpenStream(action.stream)}
          >
            {action.key === 'review'
              ? translate('auto.components.auto-evolve-center.overview.action.review', 'Review')
              : translate('auto.components.auto-evolve-center.overview.action.decide', 'Decide')}
          </Button>
        ) : prUrl ? (
          <>
            <a
              href={prUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="ae-overview-pr-link"
            >
              {prLinkLabel(prUrl)} ↗
            </a>
            <span className="ae-overview-meta-dur">
              {duration ? <span>{duration}</span> : null}
              {duration && age ? <span aria-hidden> · </span> : null}
              {age ? <span>{age}</span> : null}
            </span>
          </>
        ) : (
          <>
            <span className="ae-overview-meta-age">{age ?? '—'}</span>
            <span className="ae-overview-meta-dur">
              {duration ? (
                inFlight ? (
                  translate(
                    'auto.components.auto-evolve-center.overview.elapsedDuration',
                    'Elapsed {{duration}}',
                    { duration }
                  )
                ) : (
                  duration
                )
              ) : (
                '—'
              )}
            </span>
          </>
        )}
      </div>
    </li>
  )
}

const reportMarkdownComponents: Components = {
  a: ({ children, href, title }) => {
    const safe = safeWebUrl(href)
    if (!safe) {
      return <span title={title}>{children}</span>
    }
    return (
      <a
        href={safe}
        target="_blank"
        rel="noreferrer noopener nofollow"
        title={title}
        className="ae-report-link"
      >
        {children}
      </a>
    )
  },
  img: ({ alt }) => <span>{alt ?? ''}</span>,
  table: ({ children }) => (
    <div className="ae-report-table-wrap">
      <table className="ae-report-table tabular-nums">{children}</table>
    </div>
  )
}

/**
 * Safe Markdown renderer for Morning Report (issue #758, design-14):
 * supports headings, lists, inline/fenced code, GFM tables, and http(s) links;
 * raw HTML is strictly skipped (no rehype-raw, skipHtml=true) to prevent XSS.
 */
export function MorningReportMarkdown({
  markdown
}: {
  markdown: string
}): React.JSX.Element {
  return (
    <div className="ae-report-md" data-testid="auto-evolve-report-markdown">
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={reportMarkdownComponents}
      >
        {markdown}
      </Markdown>
    </div>
  )
}

export function NeedsYouRow({
  kind,
  title,
  sub,
  actionLabel,
  onOpen,
  testId,
  leading,
  issue
}: {
  kind: 'review' | 'decision' | 'proposal'
  title: string
  sub: string
  actionLabel: string
  onOpen: (opener: HTMLElement) => void
  testId: string
  leading?: React.ReactNode
  issue?: number | null
}): React.JSX.Element {
  return (
    <li
      data-testid={testId}
      className={cn(
        'ae-overview-ny-row',
        kind === 'review' ? 'ae-row--pending' : 'ae-row--decision'
      )}
    >
      <span
        className={cn(
          'ae-pill ae-pill--xs justify-center',
          kind === 'review' || kind === 'proposal' ? 'ae-pill--info' : 'ae-pill--warning'
        )}
      >
        {kind === 'review'
          ? translate('auto.components.auto-evolve-center.needsYou.review', 'Review')
          : kind === 'proposal'
            ? translate('auto.components.auto-evolve-center.needsYou.proposal', 'Proposal')
            : translate('auto.components.auto-evolve-center.needsYou.decision', 'Decision')}
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="ae-overview-ny-line1">
          {leading}
          {issue ? <span className="ae-overview-issue-id font-mono">#{issue}</span> : null}
          <span className="truncate text-[13px] font-medium text-foreground">{title}</span>
        </div>
        <span className="truncate text-[11px] text-muted-foreground">{sub}</span>
      </div>
      <Button
        size="xs"
        variant={kind === 'review' ? 'default' : 'secondary'}
        onClick={(event) => onOpen(event.currentTarget)}
      >
        {actionLabel}
      </Button>
    </li>
  )
}
