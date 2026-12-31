import { translate } from '@/i18n/i18n'
import type { AutoEvolveCenterSnapshot } from '../../../../shared/auto-evolve-center-types'
import { notificationSummary } from './notification-stream-model'

function SummaryRow({
  label,
  value,
  tone
}: {
  label: string
  value: number
  tone: 'bad' | 'warn' | 'ok'
}): React.JSX.Element {
  return (
    <div className="ae-kv">
      <span className="ae-k">{label}</span>
      <span className={`ae-v ae-${tone}`}>{value}</span>
    </div>
  )
}

/** Right-rail 7-day notification summary (issue #759, design-15 §3.5). */
export function NotificationSummaryRail({
  snapshot,
  now
}: {
  snapshot: AutoEvolveCenterSnapshot
  now: number
}): React.JSX.Element {
  const items = snapshot.items.filter((item) => item.kind === 'notification')
  const summary = notificationSummary(items, now)
  return (
    <section className="ae-rail-card" data-testid="notification-summary-rail">
      <div className="ae-rail-head">
        <span>
          {translate(
            'auto.components.auto-evolve-center.notifications.summary.title',
            'Notification summary'
          )}
        </span>
        <span className="ae-note">
          {translate(
            'auto.components.auto-evolve-center.notifications.summary.subtitle',
            'Last 7 days'
          )}
        </span>
      </div>
      <SummaryRow
        label={translate(
          'auto.components.auto-evolve-center.notifications.summary.attention',
          'Needs attention'
        )}
        value={summary.attention}
        tone="bad"
      />
      <SummaryRow
        label={translate(
          'auto.components.auto-evolve-center.notifications.summary.retry',
          'Retryable'
        )}
        value={summary.retry}
        tone="warn"
      />
      <SummaryRow
        label={translate(
          'auto.components.auto-evolve-center.notifications.summary.merged',
          'Merged deliveries'
        )}
        value={summary.merged}
        tone="ok"
      />
      <div className="ae-divider" />
      <p className="ae-note">
        {translate(
          'auto.components.auto-evolve-center.notifications.summary.footnote',
          'Occupancy and historical attempt details stay collapsed by default.'
        )}
      </p>
    </section>
  )
}
