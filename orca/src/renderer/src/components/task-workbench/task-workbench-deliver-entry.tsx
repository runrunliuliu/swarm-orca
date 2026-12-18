import React from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { TaskWorkbenchPendingAction } from './task-workbench-pending-action'
import type { TaskWorkbenchDeliverAction } from './task-workbench-deliver-state'

function deliverKeys(key: string): string {
  return `auto.components.TaskWorkbenchDeliver.${key}`
}

/**
 * The delivery entry itself, in whichever of the four shapes the projection
 * emitted — shared by the task-page fact row and the Auto Evolve center so
 * both entries render the same button for the same projection:
 *
 * - `none` renders nothing at all: no disabled ghost, no row. A workspace that
 *   is archived or absent gets no delivery entry (`no-workspace` / `archived`).
 * - `open-terminal` / `open-session` reveals the session that already exists
 *   and never starts a second one (rule 4 / A4).
 * - `deliver` + `enabled: false` reuses `TaskWorkbenchPendingAction` for its
 *   reachability shape — the wrapper owns the `title` because a disabled
 *   `Button` cannot be hovered, and the reason is also `sr-only` text the button
 *   is `aria-describedby`, so a keyboard reader hears it too.
 * - `deliver` + enabled is a live `Button` that only opens the confirmation.
 */
export function DeliverEntry({
  action,
  entryRef,
  onOpen,
  onReveal
}: {
  action: TaskWorkbenchDeliverAction
  entryRef: React.RefObject<HTMLSpanElement | null>
  onOpen: () => void
  onReveal: () => void
}): React.JSX.Element | null {
  if (action.kind === 'none') {
    return null
  }
  let body: React.JSX.Element
  if (action.kind === 'open-terminal' || action.kind === 'open-session') {
    body = (
      <Button
        type="button"
        variant="outline"
        size="xs"
        data-testid="task-workbench-deliver-action"
        onClick={onReveal}
      >
        {action.kind === 'open-session'
          ? translate(deliverKeys('openSession'), 'Open session')
          : translate(deliverKeys('openTerminal'), 'Open terminal')}
      </Button>
    )
  } else if (!action.enabled) {
    body = (
      <TaskWorkbenchPendingAction
        label={translate(deliverKeys('action'), 'Deliver…')}
        hint={translate(action.disabledReason.key, action.disabledReason.fallback)}
        testId="task-workbench-deliver-action"
        variant="outline"
      />
    )
  } else {
    body = (
      <Button
        type="button"
        variant="outline"
        size="xs"
        data-testid="task-workbench-deliver-action"
        onClick={onOpen}
      >
        {translate(deliverKeys('action'), 'Deliver…')}
        <ChevronDown aria-hidden="true" className="opacity-60" />
      </Button>
    )
  }
  return (
    <span ref={entryRef} className="inline-flex shrink-0">
      {body}
    </span>
  )
}
