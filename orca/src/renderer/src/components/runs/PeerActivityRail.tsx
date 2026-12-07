import React from 'react'
import type { PeerTrialActivityRecord } from '../../../../shared/peer-trial'
import { formatActivityDay, formatClockSeconds } from '@/lib/peer-runs-projection'
import { activityLabel } from '@/lib/peer-overview-projection'
import { translate } from '@/i18n/i18n'

/**
 * The bounded tail of the Runner's own journal (D7/M5).
 *
 * A row shows `HH:mm:ss` (the full ISO instant stays in `title`) and the event label in full, so
 * `archive_held_unreleased` is not clipped mid-word. A day divider appears only when the calendar
 * day changes, and the old duplicate `state` line is gone: it restated a word the label carries.
 */
export function ActivityRail({
  records,
  total,
  truncated
}: {
  records: PeerTrialActivityRecord[] | null
  total: number
  truncated: boolean
}): React.JSX.Element {
  if (records === null) {
    return (
      <p className="text-[11.5px] text-muted-foreground" data-peer-activity-empty="">
        {translate(
          'components.runs.overview.activityAbsent',
          'No Runner journal has answered, so there is no activity to show.'
        )}
      </p>
    )
  }
  if (records.length === 0) {
    return (
      <p className="text-[11.5px] text-muted-foreground" data-peer-activity-empty="">
        {translate('components.runs.overview.activityNone', 'The journal has no records yet.')}
      </p>
    )
  }
  // Day separation is emitted only where the calendar day changes; a stream that stays inside one
  // day carries a single header instead of repeating a date on every row.
  let lastDay: string | null = null
  return (
    <div className="space-y-1">
      <ol className="max-h-80 space-y-0.5 overflow-y-auto pr-1 scrollbar-sleek">
        {records.toReversed().map((record) => {
          const recordDay = formatActivityDay(record.observedAt)
          const showDay = recordDay !== lastDay
          lastDay = recordDay
          return (
            <React.Fragment key={`${record.seq}-${record.event}`}>
              {showDay ? (
                <li
                  className="pt-1 text-[10px] uppercase tracking-wide text-muted-foreground"
                  data-peer-activity-day={recordDay}
                >
                  {recordDay}
                </li>
              ) : null}
              <li
                className="rounded-md border border-border/50 px-2 py-1"
                data-peer-activity-seq={record.seq}
              >
                <div className="flex items-baseline gap-2">
                  <span
                    className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground"
                    title={record.observedAt ?? undefined}
                  >
                    {formatClockSeconds(record.observedAt)}
                  </span>
                  {/* No truncation: the event name is the fact being read. The old duplicate
                      `state` line is gone — it repeated a word the event already carries. */}
                  <span className="min-w-0 flex-1 break-words text-[11.5px]">
                    {activityLabel(record)}
                  </span>
                </div>
              </li>
            </React.Fragment>
          )
        })}
      </ol>
      {truncated ? (
        <p className="text-[10.5px] text-muted-foreground">
          {translate(
            'components.runs.overview.activityTruncated',
            'Bounded tail of {{value1}} journal records; {{value0}} shown.',
            { value0: String(records.length), value1: String(total) }
          )}
        </p>
      ) : null}
    </div>
  )
}

