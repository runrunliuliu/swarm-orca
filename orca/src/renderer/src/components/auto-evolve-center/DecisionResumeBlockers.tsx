import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import { TakeoverConfirm } from './TakeoverConfirm'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'

/** Resume blockers the backend computed for a decision's frozen members
 *  (#719). Unrecoverable blockers (revoked grant, broken runtime lineage)
 *  can never be cleared by Confirm; transient ones (paused pool, expired
 *  grant, failed recheck) block resume until they clear — and a mentored
 *  escalation always keeps a manual-takeover escape for the operator. */
export function DecisionResumeBlockers({
  items,
  pending,
  disabled,
  stale,
  takeover,
  onClose
}: {
  items: AutoEvolveItem[]
  pending: ReadonlySet<string>
  disabled: boolean
  stale: boolean
  takeover: AutoEvolveCenterModel['takeover']
  onClose: () => void
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const blockers = [...new Set(items.flatMap((item) => item.decisionBlockers ?? []))]
  const takeoverItem =
    items.find((item) => item.requiresTakeover && item.attemptId) ??
    items.find(
      (item) => item.decision?.type === 'mentor_escalate' && item.attemptId
    ) ??
    null
  if (blockers.length === 0 && !takeoverItem) {
    return null
  }
  const takeoverPending = takeoverItem
    ? pending.has(`takeover:${takeoverItem.repo}:${takeoverItem.attemptId}`)
    : false
  const unrecoverable = takeoverItem?.requiresTakeover === true
  return (
    <section className="flex flex-col gap-2" data-testid="decision-blockers">
      {blockers.length > 0 ? (
        <>
          <h4 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.drawer.blockersTitle',
              'Resume blockers'
            )}
          </h4>
          <ul className="flex flex-col gap-1 rounded-md border border-status-warning-border bg-status-warning-background px-3 py-2.5 text-xs text-foreground">
            {blockers.map((reason) => (
              <li key={reason} className="break-words">
                {reason}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {takeoverItem ? (
        open ? (
          <TakeoverConfirm
            repo={takeoverItem.repo}
            attemptId={takeoverItem.attemptId ?? ''}
            taskKey={takeoverItem.taskKey || undefined}
            pending={takeoverPending}
            defaultReason={translate(
              'auto.components.auto-evolve-center.drawer.takeoverDefaultReason',
              'Decision cannot resume automatically; releasing the slot manually'
            )}
            onConfirm={async (repo, attemptId, options) => {
              const ok = await takeover(repo, attemptId, options)
              if (ok) {
                onClose()
              }
              return ok
            }}
            onCancel={() => setOpen(false)}
          />
        ) : (
          <div className="flex flex-col gap-1.5">
            <p className="text-[11px] text-muted-foreground">
              {unrecoverable
                ? translate(
                    'auto.components.auto-evolve-center.drawer.takeoverHint',
                    'These blockers cannot be cleared by confirming — take over the attempt to release its slot and settle it manually.'
                  )
                : blockers.length > 0
                  ? translate(
                      'auto.components.auto-evolve-center.drawer.takeoverHintTransient',
                      'Resume is blocked or may not be what you want — take over the attempt to release its slot and settle it manually.'
                    )
                  : translate(
                      'auto.components.auto-evolve-center.drawer.takeoverHintVoluntary',
                      'Or settle this attempt manually instead of resuming it — take over releases its slot without re-dispatching.'
                    )}
            </p>
            <div>
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || takeoverPending || stale}
                onClick={() => setOpen(true)}
              >
                {translate(
                  'auto.components.auto-evolve-center.drawer.takeoverButton',
                  'Take over…'
                )}
              </Button>
            </div>
          </div>
        )
      ) : null}
    </section>
  )
}
