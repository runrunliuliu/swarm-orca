import { boardStatusTone, type BoardStatusTone } from '@/lib/board-observation'
import type { BoardObservation } from './RunBoardPanel'
import { translate } from '@/i18n/i18n'

/**
 * The label and tone of a Board observation (design §3.1 of `docs/design/runs-page-ui.md`).
 *
 * One observation has one label, wherever it is drawn — the rail's `—`/summary column and the detail
 * tabs must not invent two words for the same case. Tone maps onto existing status tokens only; a
 * closed Board is neutral because closure is not a fault, and an unobserved Run never gets a tone at
 * all (the caller draws `—` instead).
 */
const TONE_CLASS: Record<BoardStatusTone, string> = {
  live: 'border-status-success-border bg-status-success-background text-status-success',
  pending: 'border-border/60 bg-muted/30 text-muted-foreground',
  neutral: 'border-border/60 bg-muted/30 text-muted-foreground',
  stale: 'border-status-warning-border bg-status-warning-background text-status-warning',
  error: 'border-destructive/40 bg-destructive/5 text-destructive'
}

export function boardStatusLabel(observation: BoardObservation): string {
  if (observation.presentation === 'stale') {
    return translate('components.runs.board.stateStale', 'Stale observation')
  }
  switch (observation.presentation) {
    case 'loading':
      return translate('components.runs.board.stateLoading', 'Loading')
    case 'disabled':
      return translate('components.runs.board.stateDisabled', 'OFF for this Run')
    case 'denied':
      return translate('components.runs.board.stateDenied', 'Access denied')
    case 'unsupported':
      return translate('components.runs.board.stateUnsupported', 'Unavailable')
    case 'failed':
      return translate('components.runs.board.stateFailed', 'Read failed')
    case 'empty':
      // Closure is a separate dimension: a closed Board with no posts is still closed.
      return observation.closedAt
        ? translate('components.runs.board.stateClosed', 'Closed')
        : translate('components.runs.board.stateEmpty', 'Open · no posts')
    case 'posts':
      return observation.closedAt
        ? translate('components.runs.board.stateClosed', 'Closed')
        : translate('components.runs.board.stateOpen', 'Open')
  }
}

/** The chip class for an observation, so the rail and the tab row share one palette. */
export function boardStatusChipClass(observation: BoardObservation): string {
  return TONE_CLASS[boardStatusTone(observation.presentation, observation.closedAt)]
}
