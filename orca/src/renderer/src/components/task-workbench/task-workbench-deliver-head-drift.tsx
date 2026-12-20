import React from 'react'
import { Checkbox } from '@/components/ui/checkbox'
import { translate } from '@/i18n/i18n'

/** HEAD mismatch between an accepted review and the live workspace HEAD (issue #381). */
export type TaskWorkbenchDeliverHeadDrift = {
  reviewedHead: string
  liveHead: string
}

export const HEAD_DRIFT_CONFIRM_LABEL_ID = 'task-workbench-deliver-head-drift-confirm-label'

function confirmKeys(key: string): string {
  return `auto.components.TaskWorkbenchDeliver.${key}`
}

export function TaskWorkbenchDeliverHeadDriftSection({
  headDrift,
  confirmed,
  onConfirmedChange
}: {
  headDrift: TaskWorkbenchDeliverHeadDrift
  confirmed: boolean
  onConfirmedChange: (confirmed: boolean) => void
}): React.JSX.Element {
  return (
    <div
      data-testid="task-workbench-deliver-head-drift"
      className="flex flex-col gap-1.5 rounded-md border border-status-warning-border bg-status-warning-background px-2.5 py-2 text-[11px]"
    >
      <span className="font-medium text-foreground">
        {translate(confirmKeys('headDriftTitle'), 'Workspace HEAD moved after review')}
      </span>
      <span className="text-muted-foreground">
        {translate(
          confirmKeys('headDriftDetail'),
          'Reviewed {{value0}} → current {{value1}}. The delivery agent will be asked to review and verify the incremental commits before merging.',
          {
            value0: headDrift.reviewedHead.slice(0, 8),
            value1: headDrift.liveHead.slice(0, 8)
          }
        )}
      </span>
      <span className="flex items-start gap-1.5 pt-0.5">
        <Checkbox
          id="task-workbench-deliver-head-drift-confirm"
          data-testid="task-workbench-deliver-head-drift-confirm"
          aria-labelledby={HEAD_DRIFT_CONFIRM_LABEL_ID}
          checked={confirmed}
          onCheckedChange={(next) => onConfirmedChange(next === true)}
        />
        <label
          id={HEAD_DRIFT_CONFIRM_LABEL_ID}
          htmlFor="task-workbench-deliver-head-drift-confirm"
          className="cursor-pointer leading-snug text-foreground"
        >
          {translate(
            confirmKeys('headDriftConfirm'),
            'I understand the workspace HEAD changed after review and still want to start delivery from the current HEAD.'
          )}
        </label>
      </span>
    </div>
  )
}
