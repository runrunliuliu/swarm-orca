import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'

export const DEFAULT_TAKEOVER_REASON =
  'Cross-restart reconcile stuck; releasing the slot manually'

export type TakeoverConfirmOptions = {
  taskKey?: string
  process: 'running' | 'exited' | 'unknown'
  reason: string
}

/** Shared manual-takeover confirmation: declares the original process state
 *  and a reason before settling the attempt as ManualTakeover on both
 *  stores (#414, #719). */
export function TakeoverConfirm({
  repo,
  attemptId,
  taskKey,
  pending,
  defaultReason = DEFAULT_TAKEOVER_REASON,
  onConfirm,
  onCancel
}: {
  repo: string
  attemptId: string
  taskKey?: string
  pending: boolean
  defaultReason?: string
  onConfirm: (
    repo: string,
    attemptId: string,
    options: TakeoverConfirmOptions
  ) => Promise<boolean>
  onCancel: () => void
}): React.JSX.Element {
  const [process, setProcess] = useState<'running' | 'exited' | 'unknown'>('unknown')
  const [reason, setReason] = useState(defaultReason)
  return (
    <div className="ae-inner mt-1 flex flex-col gap-2 rounded-md p-2.5">
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.activity.takeoverHint',
          'Takeover settles the attempt as ManualTakeover on both stores: the workspace and archive are kept, the slot is released, and the issue is not re-dispatched. Choose whether the original agent process is still running.'
        )}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.activity.takeoverProcess',
            'Original process'
          )}
          <select
            value={process}
            onChange={(event) => {
              const value = event.target.value
              if (value === 'running' || value === 'exited' || value === 'unknown') {
                setProcess(value)
              }
            }}
            className="h-7 rounded border border-border bg-background px-1.5 text-xs text-foreground"
          >
            <option value="unknown">
              {translate(
                'auto.components.auto-evolve-center.activity.takeoverProcessUnknown',
                'unknown (pauses pool)'
              )}
            </option>
            <option value="exited">
              {translate(
                'auto.components.auto-evolve-center.activity.takeoverProcessExited',
                'exited'
              )}
            </option>
            <option value="running">
              {translate(
                'auto.components.auto-evolve-center.activity.takeoverProcessRunning',
                'still running'
              )}
            </option>
          </select>
        </label>
        <input
          type="text"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          aria-label={translate(
            'auto.components.auto-evolve-center.activity.takeoverReasonLabel',
            'Takeover reason'
          )}
          className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground"
        />
      </div>
      <div className="flex items-center gap-2">
        <Button
          size="xs"
          variant="destructive"
          disabled={pending || !reason.trim()}
          onClick={() =>
            void onConfirm(repo, attemptId, { taskKey, process, reason: reason.trim() })
          }
        >
          {translate(
            'auto.components.auto-evolve-center.activity.confirmTakeover',
            'Confirm takeover'
          )}
        </Button>
        <Button size="xs" variant="ghost" disabled={pending} onClick={onCancel}>
          {translate('auto.components.auto-evolve-center.activity.cancel', 'Cancel')}
        </Button>
      </div>
    </div>
  )
}
