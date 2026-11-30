import { OrchestrationError } from './orchestration-error'
import {
  MAX_NAMED_BLOCKERS,
  MAX_NEXT_STEPS,
  strictRetirementResidualTerminals,
  type StrictRetirementInventory,
  type StrictRetirementResidualSettlement
} from './strict-retirement-inventory'

/**
 * What to do about the surfaces a retirement leaves behind.
 *
 * Kept apart from `strict-retirement-inventory.ts` (which computes *what* is left) because this is
 * the advice layer: the only place that writes the "release it first, or say why it stays"
 * acknowledgement and the count that distinguishes a kept surface from a missed release.
 */

/** What a receipt left behind, counted by settlement so `total: 0` is not the only readable state. */
export type StrictRetirementResidualSummary = {
  total: number
  /** Surfaces a release decided and kept (`retained`). */
  retained: number
  /** Surfaces no release ever reached (`not_requested`, or a Worker row with no resource row). */
  neverReleased: number
}

export function strictRetirementResidualSummary(
  residuals: readonly { settlement: StrictRetirementResidualSettlement }[]
): StrictRetirementResidualSummary {
  const retained = residuals.filter((entry) => entry.settlement === 'retained').length
  return { total: residuals.length, retained, neverReleased: residuals.length - retained }
}

/**
 * Retiring with a surface still there is a decision, so the caller has to say it out loud.
 *
 * This gate is deliberately clearable on both sides and therefore neither reintroduces issue #69's
 * deadlock nor resurrects "the process must exit first": every residual is either released (a
 * mutation on a Run that is not retired yet) or acknowledged with `--accept-residuals <reason>`,
 * which the same caller supplies. It gates nothing on process liveness — a `live` pane with a
 * settled Dispatch retires exactly like an exited one, and a Run with no residual is not asked.
 */
export function assertStrictRetirementResidualsAccepted(
  inventory: StrictRetirementInventory,
  runId: string,
  acceptResiduals: string | undefined
): void {
  if (acceptResiduals !== undefined) {
    if (acceptResiduals.trim().length === 0) {
      // `OptionalString` already drops "", so this is blank space: an audit record of a decision
      // nobody made. Refuse it here rather than storing `{}` as the reason a surface stayed.
      throw new OrchestrationError(
        'invalid_argument',
        `Run ${runId}: --accept-residuals records why a surface stays, so a blank reason records ` +
          'nothing. Pass the reason (for example --accept-residuals "user-owned pane kept for the ' +
          'human"), or release the surface instead of accepting it.'
      )
    }
    return
  }
  const residuals = strictRetirementResidualTerminals(inventory)
  if (residuals.length === 0) {
    return
  }
  const named = residuals
    .slice(0, MAX_NAMED_BLOCKERS)
    .map((entry) => `dispatch ${entry.dispatchId} (${entry.releaseState})`)
    .join(', ')
  const rest = residuals.length - MAX_NAMED_BLOCKERS
  throw new OrchestrationError(
    'strict_coordinator_required',
    `Run ${runId}: retirement would leave ${residuals.length} terminal(s) behind — ` +
      `${rest > 0 ? `${named} and ${rest} more` : named}. Release them before retiring, or accept ` +
      'them explicitly with --accept-residuals "<why the surface stays>". A left-behind surface ' +
      'is recorded, not released, and no orchestration call can release it afterwards.',
    {
      runId,
      blockers: residuals.map((entry) => ({
        kind: 'resource' as const,
        id: entry.dispatchId,
        state: entry.releaseState,
        ...(entry.resourceId ? { resourceId: entry.resourceId } : {})
      })),
      nextSteps: [
        // Unfiltered on purpose: `--terminal-state retained` is blind to exactly the
        // `not_requested` rows this refusal mostly fires on (they list as `reclaimable`), so the
        // first step a reader follows returned nothing. One command that shows every row beats a
        // filter that shows one of the two states a residual can have.
        `orca orchestration worker-list --run ${runId} --json`,
        // Per-item steps are the long tail; the two that are always true — enumerate, or accept —
        // never get cut by the budget, because advice that silently loses its escape hatch is the
        // failure this refusal exists to avoid.
        ...[
          ...new Set(
            residuals
              .filter((entry) => entry.resourceId !== null)
              .map(
                (entry) => `orca orchestration worker-release --dispatch ${entry.dispatchId} --json`
              )
          )
        ].slice(0, MAX_NEXT_STEPS - 2),
        `orca orchestration run-retire-strict --run ${runId} ` +
          '--generation <observed_generation> --decision <reconciliation_reference> ' +
          '--accept-residuals "<why the surface stays>" --json'
      ]
    }
  )
}
