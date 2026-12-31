import { useState } from 'react'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import { formatCenterAge, itemProject, itemTaskFlowMerged } from './auto-evolve-center-model'
import {
  itemStateLabel,
  itemStatusLabel,
  taskFlowReasonLabel,
  taskFlowStateLabel
} from './auto-evolve-center-labels'
import { RetryApproval, TaskFlowActions } from './ItemStreams'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import {
  notificationLocalDateKey,
  notificationRetryAvailable,
  notificationSeverity,
  notificationTimestamp,
  safeWebUrl,
  type NotificationDayKind,
  type NotificationSeverity
} from './notification-stream-model'

const REASON_CLAMP_LENGTH = 180

function severityChipClass(severity: NotificationSeverity): string {
  switch (severity) {
    case 'danger':
      return 'ae-pill--danger'
    case 'warning':
      return 'ae-pill--warning'
    case 'success':
      return 'ae-pill--success'
    case 'neutral':
      return 'ae-pill--neutral'
  }
}

function severityDotClass(severity: NotificationSeverity): string {
  switch (severity) {
    case 'danger':
      return 'bg-destructive'
    case 'warning':
      return 'bg-status-warning'
    case 'success':
      return 'bg-status-success'
    case 'neutral':
      return 'bg-muted-foreground/50'
  }
}

function severityLabel(item: AutoEvolveItem): string {
  if (itemTaskFlowMerged(item)) {
    return item.taskFlow
      ? itemStatusLabel(item)
      : translate('auto.components.auto-evolve-center.overview.merged', 'Merged')
  }
  return itemStatusLabel(item)
}

function notificationClock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

function notificationTimeLabel(
  item: AutoEvolveItem,
  now: number,
  dayKind: NotificationDayKind
): string {
  const at = notificationTimestamp(item)
  if (at === null) {
    return '—'
  }
  if (dayKind === 'today') {
    return formatCenterAge(at, now)
  }
  if (dayKind === 'yesterday') {
    return translate(
      'auto.components.auto-evolve-center.notifications.time.yesterdayAt',
      'Yesterday {{time}}',
      { time: notificationClock(at) }
    )
  }
  return `${notificationLocalDateKey(at)} ${notificationClock(at)}`
}

function modelLabel(item: AutoEvolveItem): string {
  const agent = item.agent || ''
  const model = item.modelId || ''
  if (agent && model) {
    return `${agent}:${model}`
  }
  return agent || model || ''
}

function prLinkLabel(url: string): string {
  const base = translate('auto.components.auto-evolve-center.delivery.viewPr', 'PR')
  const match = /\/(?:pulls?|merge_requests)\/(\d+)/.exec(url)
  return match ? `${base} #${match[1]}` : base
}

function notificationReason(item: AutoEvolveItem): string {
  if (itemTaskFlowMerged(item)) {
    return ''
  }
  return item.taskFlow?.reason ? taskFlowReasonLabel(item.taskFlow.reason) : item.reason
}

type TechRow = { label: string; value: string }

function techRows(item: AutoEvolveItem): TechRow[] {
  const rows: TechRow[] = []
  const attemptState = itemStateLabel(item.state)
  const attemptReason = item.reason ? ` · ${item.reason}` : ''
  const merged = itemTaskFlowMerged(item)
  if (merged) {
    rows.push({
      label: translate(
        'auto.components.auto-evolve-center.notifications.tech.history',
        'Historical attempt'
      ),
      value: `${attemptState}${attemptReason}`
    })
  } else {
    rows.push({
      label: translate(
        'auto.components.auto-evolve-center.notifications.tech.attemptState',
        'Attempt state'
      ),
      value: `${attemptState}${attemptReason}`
    })
  }
  if (item.taskFlow) {
    const flowReason = item.taskFlow.reason ? ` · ${taskFlowReasonLabel(item.taskFlow.reason)}` : ''
    rows.push({
      label: translate(
        'auto.components.auto-evolve-center.notifications.tech.taskFlow',
        'Task flow'
      ),
      value: `${taskFlowStateLabel(item.taskFlow.state)}${flowReason}`
    })
  }
  const head = item.taskFlow?.headSha || item.head || ''
  const target = item.taskFlow?.targetBranch || ''
  if (head || target) {
    rows.push({
      label: translate(
        'auto.components.auto-evolve-center.notifications.tech.headTarget',
        'Head / target'
      ),
      value: `${head || '—'}${target ? ` · target: ${target}` : ''}`
    })
  }
  if (item.retry) {
    rows.push({
      label: translate(
        'auto.components.auto-evolve-center.notifications.tech.retryGate',
        'Retry gate'
      ),
      value: item.retry.reason ?? (item.retry.eligible ? 'eligible' : 'blocked')
    })
  }
  if (item.occupancy) {
    rows.push({
      label: translate(
        'auto.components.auto-evolve-center.notifications.tech.occupancy',
        'Occupancy'
      ),
      value: [
        `${translate('auto.components.auto-evolve-center.claim', 'Claim')} ${item.occupancy.issueClaim}`,
        `${translate('auto.components.auto-evolve-center.slot', 'Slot')} ${item.occupancy.executionSlot}`,
        `${translate('auto.components.auto-evolve-center.reservation', 'Reservation')} ${item.occupancy.reservation}`
      ].join(' · ')
    })
  }
  if (item.verificationCommand) {
    rows.push({
      label: translate(
        'auto.components.auto-evolve-center.notifications.tech.verification',
        'Verification'
      ),
      value: item.verificationCommand
    })
  }
  return rows
}

export function NotificationRow({
  model,
  item,
  now,
  dayKind
}: {
  model: AutoEvolveCenterModel
  item: AutoEvolveItem
  now: number
  dayKind: NotificationDayKind
}): React.JSX.Element {
  const [reasonOpen, setReasonOpen] = useState(false)
  const [techOpen, setTechOpen] = useState(false)
  const severity = notificationSeverity(item)
  const merged = itemTaskFlowMerged(item)
  const reason = notificationReason(item)
  const longReason = reason.length > REASON_CLAMP_LENGTH
  const timeLabel = notificationTimeLabel(item, now, dayKind)
  const project = itemProject(item)
  const modelText = modelLabel(item)
  const prUrl = safeWebUrl(item.taskFlow?.prUrl) ?? safeWebUrl(item.mergePrUrl)
  const commit = item.taskFlow?.commit || item.mergeCommit || ''
  const showRetry = !merged && (item.retry?.authorized === true || notificationRetryAvailable(item))
  const details = techRows(item)

  return (
    <li className={cn('ae-notification-row', `ae-notification-row--${severity}`)}>
      <div className="ae-notification-top">
        <span className={cn('ae-pill ae-pill--xs', severityChipClass(severity))}>
          <span className={cn('ae-notification-sev-dot', severityDotClass(severity))} aria-hidden />
          {severityLabel(item)}
        </span>
        {item.issue ? <span className="ae-notification-issue font-mono">#{item.issue}</span> : null}
        <span className="ae-notification-title" title={item.title}>
          {item.title}
        </span>
        <span className="ae-notification-time tabular-nums">{timeLabel}</span>
      </div>
      {reason ? (
        <div className="ae-notification-reason-wrap">
          <p className={cn('ae-notification-reason', longReason && !reasonOpen && 'is-clamped')}>
            {reason}
          </p>
          {longReason ? (
            <button
              type="button"
              className="ae-notification-reason-toggle"
              aria-expanded={reasonOpen}
              onClick={() => setReasonOpen((open) => !open)}
            >
              {reasonOpen
                ? translate(
                    'auto.components.auto-evolve-center.notifications.reason.collapse',
                    'Collapse reason'
                  )
                : translate(
                    'auto.components.auto-evolve-center.notifications.reason.expand',
                    'Show full reason'
                  )}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="ae-notification-footer">
        {project ? <span className="ae-notification-repo">{project}</span> : null}
        {modelText ? <span className="ae-notification-model font-mono">{modelText}</span> : null}
        {prUrl ? (
          <a href={prUrl} target="_blank" rel="noreferrer noopener" className="ae-notification-pr">
            {prLinkLabel(prUrl)} ↗
          </a>
        ) : null}
        {merged && commit ? (
          <span className="ae-notification-commit font-mono">{commit.slice(0, 8)}</span>
        ) : null}
        <span className="ae-notification-footer-spacer" />
        {showRetry ? <RetryApproval model={model} item={item} /> : null}
        {merged ? null : <TaskFlowActions model={model} item={item} />}
        {details.length > 0 ? (
          <button
            type="button"
            className="ae-notification-tech-toggle"
            aria-expanded={techOpen}
            onClick={() => setTechOpen((open) => !open)}
          >
            {techOpen
              ? translate(
                  'auto.components.auto-evolve-center.notifications.tech.hide',
                  'Hide technical details'
                )
              : translate(
                  'auto.components.auto-evolve-center.notifications.tech.toggle',
                  'Technical details'
                )}
            <span aria-hidden>{techOpen ? ' ▾' : ' ▸'}</span>
          </button>
        ) : null}
      </div>
      {techOpen && details.length > 0 ? (
        <div className="ae-notification-tech" data-testid="notification-tech-details">
          {details.map((row) => (
            <div key={row.label} className="ae-notification-tech-row">
              <span className="ae-notification-tech-key">{row.label}</span>
              <span className="ae-notification-tech-value">{row.value}</span>
            </div>
          ))}
        </div>
      ) : null}
    </li>
  )
}
