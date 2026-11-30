import type { WorkerDispatchState } from './types'

export type WorkerTerminalOwnershipState =
  | 'owned'
  | 'transferred'
  | 'user_owned'
  | 'external'
  | 'released'

export type WorkerTerminalReleaseState =
  | 'not_requested'
  | 'retained'
  | 'requested'
  | 'releasing'
  | 'released'
  | 'unknown'

export type WorkerTerminalRetainedReason =
  | 'external_terminal'
  | 'ownership_transferred'
  | 'user_takeover'
  | 'user_requested'
  | 'no_owned_resource'
  | 'identity_unproven'
  | 'legacy_ambiguous'
  | 'federation_unsupported'
  // A claim that carried no first-hand pane evidence (or a retention) arrived for a terminal
  // `worker-start` never managed to place on a surface a user could reach. That is not the same
  // fact as `user_takeover`: nothing proves a human was at a pane, so orchestration keeps release
  // authority instead of fencing the terminal forever. Recorded on the resource row as evidence,
  // never as an alternative spelling of `user_takeover`.
  | 'background_surface'
  // A takeover that arrived with first-hand evidence of a mounted pane (the desktop renderer named
  // the pane it was typing in, or a paired phone reported a key against a handle main still
  // resolves to a live pane) on a terminal `worker-start` never managed to make discoverable.
  // The creation-time snapshot says "no tab ever hosted it"; the claim says "there is one now",
  // because `orca terminal focus` — or the phone's own terminal tab — is exactly how a user adopts
  // a background spawn after the fact.
  // A live pane a human is typing in outranks a stale snapshot, so ownership moves to the user —
  // but the row keeps the surface fact in its own label, so no receipt can call this an ordinary
  // takeover, and no reader can downgrade it back to disposable on the strength of the snapshot.
  | 'user_takeover_adopted'
  // A recorded takeover claim on a terminal the creation snapshot says nobody could reach, which
  // the request stage proved to have a pane mounted on its handle *right now* (W11 probe D).
  //
  // Receipt-level only: this value is never written to `retained_reason`. The row keeps its
  // `user_owned` fence and whichever label it already carried (a NULL label is recorded as the
  // narrower durable fact, `user_takeover`), which is what keeps a later request — the pane is gone
  // by then — inside the `{NULL, user_takeover}` allow-list so the claim can still be corrected. A
  // row labelled `pane_mounted` would fail that allow-list and be fenced forever.
  //
  // On the receipt it says both facts at once: the snapshot's surface fact and the live pane that
  // outranks it. It is not `user_takeover` because the honest next step differs — the pane
  // demonstrably exists in a window, so the undiscoverable takeover text ("it may not exist in any
  // Orca window, do not try to close anything by hand") would be false.
  | 'pane_mounted'
  // A settled worker that was stopped or abandoned. Release is post-completion cleanup, so no
  // release path can retire this row: the worker state is final and every retry answers with this
  // same receipt. `identity_unproven` is a different fact (a live-looking worker whose terminal
  // identity cannot be re-proven) and its advice is "retry once the inventory catches up", which for
  // these rows can never come true (W11 §4).
  //
  // Receipt-level only, and deliberately not a row label: the request stage returns this without
  // writing anything, so the resource keeps whatever its last writer stored (`user_requested` after
  // an abandon, `identity_unproven` after a rolled-back close). `worker-show` reads the row, so it
  // can name a different label than the receipt — expected, and documented here so nobody "fixes"
  // it by overwriting a durable label with a receipt reason.
  | 'worker_state_unproven'

/**
 * Every label `worker_terminal_resources.retained_reason` may carry, at runtime.
 *
 * Why a record and not a `readonly X[]` cast: a union member missing here (or a misspelling)
 * fails compilation, so adding a label without teaching this reader about it cannot ship. The
 * reader needs a runtime list because the column is a plain `string | null`: a hand-edited or
 * future-written row must be classified by name, not assumed into the union.
 */
const WORKER_TERMINAL_RETAINED_REASON_LABELS: Record<WorkerTerminalRetainedReason, true> = {
  external_terminal: true,
  ownership_transferred: true,
  user_takeover: true,
  user_requested: true,
  no_owned_resource: true,
  identity_unproven: true,
  legacy_ambiguous: true,
  federation_unsupported: true,
  background_surface: true,
  user_takeover_adopted: true,
  pane_mounted: true,
  worker_state_unproven: true
}

/** Whether a durable row label is one this build knows, so a receipt can name it unasserted. */
export function isWorkerTerminalRetainedReason(
  value: unknown
): value is WorkerTerminalRetainedReason {
  return typeof value === 'string' && Object.hasOwn(WORKER_TERMINAL_RETAINED_REASON_LABELS, value)
}

/**
 * What `worker-start` recorded about the surface a worker terminal was created on.
 *
 * `undiscoverable` is the durable counterpart of a failed reveal: the process exists, but no tab
 * hosted it at creation. `background` is the ordinary off-screen spawn that may still be adopted
 * by a desktop or a phone later. It is a snapshot of the creation moment, so only first-hand
 * evidence from the claim itself may overrule it.
 */
export type WorkerTerminalSurface = 'visible' | 'background' | 'undiscoverable' | 'unknown'

/** `typeof value === 'object'` with null excluded: the one narrowing this parser needs. */
function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Reads the creation-time surface evidence of one terminal out of `worker_dispatches.effects`.
 *
 * Written as a parser rather than a typed import because the effect list is durable JSON that
 * outlives the writer: an older row, a partial write, or a future extra field must degrade to
 * `unknown`, never to a guess.
 */
export function workerTerminalSurfaceFromEffects(
  effectsJson: string | null | undefined,
  terminalHandle: string
): WorkerTerminalSurface {
  if (!effectsJson) {
    return 'unknown'
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(effectsJson)
  } catch {
    return 'unknown'
  }
  if (!Array.isArray(parsed)) {
    return 'unknown'
  }
  const effect = parsed.find(
    (entry): entry is Record<string, unknown> =>
      isObjectLike(entry) && entry.kind === 'terminal' && entry.id === terminalHandle
  )
  if (!effect) {
    return 'unknown'
  }
  // `discovery.discoverable === false` is the contract: `worker-topology` writes that object only
  // when no renderer could adopt the PTY into a tab, and its absence means the tab was adopted.
  const discovery = effect.discovery
  if (isObjectLike(discovery)) {
    return discovery.discoverable === false ? 'undiscoverable' : recordedSurface(effect)
  }
  // The reveal warning is only ever written by a create that could not adopt the PTY into a tab,
  // and it outranks the recorded `surface` (which stays `background` in exactly that branch).
  //
  // Read it for rows that predate `discovery` and for nothing else: those rows are frozen JSON, so
  // the sentence in them can never be reworded, while a *current* writer must not be able to reverse
  // a verdict by editing prose. Every row written since carries the field, so this bridge retires
  // itself as the old rows are released — a reader that looked at the warning unconditionally would
  // instead silently decay to `background` the day the wording changed (issue #69).
  //
  // Why `visible` is settled first (review NIT-2): `warning` is an open string on the create
  // contract, and nothing in this parser proves it was written in the same breath as `surface`. A row
  // whose surface a renderer really did adopt must not be downgraded by a stray sentence, so
  // first-hand evidence of adoption outranks prose — the same precedence `user_takeover_adopted`
  // applies one layer up. No writer produces such a row today; this is the guard for the next one.
  if (
    recordedSurface(effect) !== 'visible' &&
    typeof effect.warning === 'string' &&
    /could not make it discoverable/i.test(effect.warning)
  ) {
    return 'undiscoverable'
  }
  return recordedSurface(effect)
}

function recordedSurface(effect: Record<string, unknown>): WorkerTerminalSurface {
  if (effect.surface === 'visible' || effect.surface === 'background') {
    return effect.surface
  }
  return 'unknown'
}

/**
 * Whether a terminal on this surface could have hosted a pane at all.
 *
 * A claim on a terminal that was never made discoverable starts as unattributable: as far as the
 * creation snapshot knows, there was no pane to type into, and honouring it blindly would report
 * `user_takeover` for a background surface and fence its release forever (issue #69). Anything
 * else stays a real takeover — including the plain `background` spawn, which a desktop or a phone
 * can adopt and genuinely drive. The claim's own evidence is adjudicated separately, because this
 * snapshot is only true of the moment the terminal was created.
 */
export function takeoverClaimIsUserReachable(surface: WorkerTerminalSurface): boolean {
  return surface !== 'undiscoverable'
}

/**
 * Where a `workerTerminalUserInput` claim got the pane identity it asks orchestration to fence.
 *
 * - `renderer_pane`: the renderer named the pane it is typing into (`params.paneKey`), or named a
 *   structured session whose pane key main resolved. A pane key is a credential that never leaves
 *   main, so a caller holding it is looking at that pane — first-hand evidence of a mounted pane.
 * - `mobile_pane`: a paired phone reported the keystroke on its authenticated connection (the
 *   transport-derived `clientKind`, not a request field) and main resolved a *live* pane from the
 *   public handle. A phone holds no pane key for a terminal it is merely watching — `terminal.list`
 *   hands it handles — so its evidence cannot live in the params; but a key the phone really typed
 *   did land in a pane that is still there, which is exactly the fact `renderer_pane` carries.
 *   Discounting it closed panes phone users were typing in (issue #69, R5 probe B').
 * - `terminal_handle`: main reverse-resolved the pane key from the public `terminal` handle, which
 *   is printed in receipts, `worker-list` and `effects`. It identifies a terminal, not a pane.
 * - `unknown`: a caller that named no provenance. It is not first-hand evidence, so it cannot
 *   overrule the creation snapshot; it is kept as a distinct value so a receipt can say so.
 */
export type WorkerTerminalClaimSource =
  | 'renderer_pane'
  | 'mobile_pane'
  | 'terminal_handle'
  | 'unknown'

export type WorkerTerminalClaimVerdict = 'takeover' | 'background_surface'

/**
 * Whether a takeover claim moves ownership away from orchestration, and on what basis.
 *
 * First-hand evidence beats the snapshot: a renderer that names its own pane, or a paired phone that
 * reports a key against a handle main still resolves to a live pane, is looking at a pane right now,
 * so a terminal `worker-start` could not make discoverable is a real takeover once that pane appears
 * — which is the only lawful way to adopt one after the fact (`orca terminal focus`, or the phone's
 * own terminal tab). Discounting such a claim is what silently closed a pane a human was typing in
 * (R2 on issue #69, and again for phone users in R5).
 *
 * Everything else is decided by the creation snapshot, because a claim addressed by the public
 * terminal handle adds no evidence that a pane existed — including a handle looked up on behalf of a
 * desktop renderer, which has the pane key and did not send it.
 */
export function adjudicateWorkerTerminalClaim(params: {
  surface: WorkerTerminalSurface
  claimSource?: WorkerTerminalClaimSource
}): WorkerTerminalClaimVerdict {
  if (params.claimSource === 'renderer_pane' || params.claimSource === 'mobile_pane') {
    return 'takeover'
  }
  return takeoverClaimIsUserReachable(params.surface) ? 'takeover' : 'background_surface'
}

/**
 * The durable label an honoured claim is recorded under.
 *
 * `user_takeover_adopted` is not a weaker takeover: it says the ownership fact and the surface fact
 * at once, so a receipt can report both and a request-stage correction can tell a first-hand claim
 * apart from a claim the creation snapshot never supported.
 */
export function takeoverRetainedReason(
  surface: WorkerTerminalSurface
): WorkerTerminalRetainedReason {
  return surface === 'undiscoverable' ? 'user_takeover_adopted' : 'user_takeover'
}

export type WorkerTerminalTakeoverClaim = {
  paneKey: string
  claimSource: WorkerTerminalClaimSource
}

/** The runtime lookups a `workerTerminalUserInput` claim is resolved through. */
export type WorkerTerminalUserInputResolver = {
  getStructuredWorkerPaneKeyForSession(sessionId: string): string | null | undefined
  getTerminalPaneKey(handle: string): string | null | undefined
  /** Liveness-gated: answers only while the exact pane is still backed by a connected PTY. */
  getLiveTerminalPaneKey(handle: string): string | null | undefined
}

/**
 * What the *transport* established about the caller, never what the request asked us to believe.
 *
 * `mobileClient` is `clientKind === 'mobile'`, which the WebSocket boundary derives from the
 * authenticated device scope. A caller cannot set it by choosing params, so declaring the phone's
 * evidence here is unforgeable by every other client of a handle-addressed claim.
 */
export type WorkerTerminalClaimCallerContext = {
  mobileClient?: boolean
}

/**
 * Which pane a claim addresses, and which kind of evidence named it.
 *
 * Kept next to the adjudication that consumes it so the caller cannot quietly drop the provenance:
 * the handler's resolution order is the only place that knows whether the pane key came from the
 * renderer or from a reverse lookup of a public handle.
 */
export function resolveWorkerTerminalUserInputClaim(
  params: { paneKey?: string; sessionId?: string; terminal?: string },
  runtime: WorkerTerminalUserInputResolver,
  caller: WorkerTerminalClaimCallerContext = {}
): WorkerTerminalTakeoverClaim | null {
  if (params.paneKey) {
    return { paneKey: params.paneKey, claimSource: 'renderer_pane' }
  }
  if (params.sessionId) {
    const paneKey = runtime.getStructuredWorkerPaneKeyForSession(params.sessionId)
    return paneKey ? { paneKey, claimSource: 'renderer_pane' } : null
  }
  if (!params.terminal) {
    return null
  }
  // A phone can only name a handle, so its provenance has to come from the connection rather than
  // the params — and only a *live* pane counts: the claim is first-hand just when a liveness-gated
  // lookup still resolves the handle to a pane that exists now. Every other handle-addressed caller
  // keeps the baseline lookup and the baseline (discounted) provenance, so a desktop that could have
  // named its pane and did not is still not first-hand evidence.
  //
  // A phone whose pane no longer resolves falls through to the discounted shape instead of being
  // dropped: the writer then still records what arrived, and the row keeps release authority, which
  // is the same verdict a desktop handle claim gets. Dropping it silently would report a claim that
  // never happened (issue #69, R2 §3.1/R1 fence residual).
  const livePaneKey = caller.mobileClient ? runtime.getLiveTerminalPaneKey(params.terminal) : null
  if (livePaneKey) {
    return { paneKey: livePaneKey, claimSource: 'mobile_pane' }
  }
  const paneKey = runtime.getTerminalPaneKey(params.terminal)
  return paneKey ? { paneKey, claimSource: 'terminal_handle' } : null
}

export type WorkerTerminalArchiveStatus = 'captured' | 'empty' | 'unavailable'

export type WorkerTerminalResourceRow = {
  id: string
  origin_dispatch_id: string
  owner_dispatch_id: string
  prior_owner_dispatch_ids: string
  worktree_id: string | null
  terminal_handle: string
  pane_key: string | null
  process_incarnation: string | null
  endpoint_id: string | null
  endpoint_incarnation: string | null
  host_scope: string | null
  ownership_state: WorkerTerminalOwnershipState
  release_state: WorkerTerminalReleaseState
  retained_reason: string | null
  release_requested_at: string | null
  release_completed_at: string | null
  release_error: string | null
  recovery_attempt_count: number
  last_recovery_at: string | null
  archive_source: string | null
  archive_status: WorkerTerminalArchiveStatus | null
  created_at: string
  updated_at: string
}

// Terminal state exposed by worker-list; process accounting, never Task/Dispatch outcome.
export type WorkerTerminalListState =
  | 'active'
  | 'reclaimable'
  | 'retained'
  | 'release_pending'
  | 'release_unknown'
  | 'released'

export type WorkerDispatchListState = WorkerDispatchState | 'unsupervised'

/**
 * The frozen output sources a released worker can be read back from.
 *
 * One name so widening it stays a single edit: the capture, the durable write, and the archived
 * read all have to admit the same set, and a kind that reaches the row but not the read side is an
 * archived worker that throws instead of answering.
 */
export type WorkerTerminalArchiveKind = 'transcript_pin' | 'terminal_tail' | 'structured_journal'

export type WorkerTerminalArchiveRow = {
  dispatch_id: string
  resource_id: string
  kind: WorkerTerminalArchiveKind
  content: string
  created_at: string
}

export const WORKER_SETTLED_STATES: readonly WorkerDispatchState[] = [
  'succeeded',
  'failed',
  'stopped',
  'abandoned'
]

export const WORKER_RELEASABLE_STATES: readonly WorkerDispatchState[] = ['succeeded', 'failed']

// Process accounting for worker-list; deliberately independent of Task/Dispatch outcome.
export function deriveWorkerTerminalListState(params: {
  workerState: WorkerDispatchListState
  agentTerminalHandle: string | null
  resource: Pick<WorkerTerminalResourceRow, 'ownership_state' | 'release_state'> | null
}): WorkerTerminalListState | null {
  const { resource } = params
  if (!resource) {
    return params.agentTerminalHandle ? 'retained' : null
  }
  if (resource.release_state === 'released') {
    return 'released'
  }
  if (resource.release_state === 'unknown') {
    return 'release_unknown'
  }
  if (resource.release_state === 'requested' || resource.release_state === 'releasing') {
    return 'release_pending'
  }
  if (resource.ownership_state !== 'owned' || resource.release_state === 'retained') {
    return 'retained'
  }
  if (
    params.workerState !== 'unsupervised' &&
    WORKER_RELEASABLE_STATES.includes(params.workerState)
  ) {
    return 'reclaimable'
  }
  return params.workerState !== 'unsupervised' && WORKER_SETTLED_STATES.includes(params.workerState)
    ? 'retained'
    : 'active'
}

export type WorkerTerminalReleaseDecision =
  | { action: 'already_released' }
  | { action: 'retained'; reason: WorkerTerminalRetainedReason }
  | { action: 'proceed' }

// The single (ownership_state, release_state) -> action table. Both release guards read it, so a
// resource the dispatch no longer owns can never be settled as released down either path.
export function decideWorkerTerminalRelease(
  resource: Pick<WorkerTerminalResourceRow, 'ownership_state' | 'release_state' | 'retained_reason'>
): WorkerTerminalReleaseDecision {
  if (resource.release_state === 'released' || resource.ownership_state === 'released') {
    return { action: 'already_released' }
  }
  switch (resource.ownership_state) {
    case 'external':
      return {
        action: 'retained',
        reason: (resource.retained_reason as WorkerTerminalRetainedReason) ?? 'external_terminal'
      }
    case 'user_owned':
      // The recorded basis decides the reported reason. Hard-coding `user_takeover` here is what
      // let a claim on a background surface be published as a user takeover; the row already knows
      // which claim it holds, so read it instead of relabelling it.
      //
      // Why there is no `user_owned + background_surface` arm: no writer produces that pair (the
      // surface note is only ever written on a row orchestration still owns, and a takeover writes
      // one of the two labels below). Keeping an arm for it meant a hand-repaired row would be told
      // "retry worker-release to close it" while `user_owned` can never be closed — the empty
      // action issue #69 complains about. Such a row is now read as the takeover it claims to be,
      // which at worst retains a terminal instead of promising a close that cannot happen.
      return {
        action: 'retained',
        reason:
          resource.retained_reason === 'user_takeover_adopted'
            ? 'user_takeover_adopted'
            : 'user_takeover'
      }
    case 'transferred':
      return { action: 'retained', reason: 'ownership_transferred' }
    case 'owned':
      return { action: 'proceed' }
  }
}

/** SQL form of the table's `proceed` arm, for the compare-and-set race guard on the same row. */
export const WORKER_TERMINAL_RELEASABLE_ROW_SQL =
  "ownership_state = 'owned' AND release_state <> 'released'"

/**
 * The executable, in-policy next step for a receipt that did NOT close anything.
 *
 * `processAction: 'none'` on its own is what left the strict Run deadlocked: the coordinator could
 * not tell whether to retry, wait, or hand the pane back. Every retained arm therefore names the
 * reason-specific way out instead of leaving the caller to guess (issue #69).
 */
export function retainedRecovery(
  dispatchId: string,
  reason: WorkerTerminalRetainedReason,
  surface: WorkerTerminalSurface = 'unknown'
): string {
  const inspect = `orca orchestration worker-show --dispatch ${dispatchId} --json`
  switch (reason) {
    case 'user_takeover':
      // The two halves of this sentence come from different facts and must not be merged: the
      // takeover is a keystroke, while the surface note says the creation snapshot could not place
      // the terminal in a tab. A row can carry both (a claim recorded before the surface was
      // consulted), and then "close that pane yourself" is advice the caller cannot follow — so the
      // undiscoverable variant says what to do instead of pretending the pane is on screen.
      return surface === 'undiscoverable'
        ? `A user keystroke owns this pane, so orchestration will not close it. The creation record for this terminal says Orca could not make it discoverable, so it may not exist in any Orca window: do not try to close anything by hand and do not treat this as settled surface evidence — report the Dispatch to the orchestration owner, and retirement lists the terminal as a residual rather than closing it. If you can see the pane, close it yourself (it is yours) or let its process exit, then re-run worker-release. Inspect first with: ${inspect}.`
        : `A real user keystroke owns this pane, so orchestration will not close it. Legal unblock: close that pane yourself in Orca (it is yours) or let its process exit, then re-run worker-release for this Dispatch — it settles as released once the pane is gone. Inspect first with: ${inspect}. Do not substitute \`orca terminal close\`.`
    case 'user_takeover_adopted':
      return `A mounted pane claimed this terminal by keystroke after worker-start could not make it discoverable, so a user adopted it (\`orca terminal focus\`, or the phone's own terminal tab) and is driving it now — orchestration will not close a pane a human is typing in, and the row records both facts. Legal unblock: close that pane yourself in Orca (it is yours) or let its process exit, then re-run worker-release; it settles as released once the pane is gone. Inspect first with: ${inspect}. Do not substitute \`orca terminal close\`.`
    case 'pane_mounted':
      // Deliberately not the `user_takeover` + `undiscoverable` text: `surface` here describes the
      // creation moment, and this row's whole reason for being retained is that a pane is mounted
      // now. Promising "report it, it may not exist in any window" would be the same class of
      // unexecutable advice issue #69 is about.
      return `A pane is mounted on this terminal right now, so orchestration will not close it: the creation record says the terminal was never made discoverable, but a live pane outranks that snapshot. Legal unblock: close that pane yourself in Orca (it is yours) or let its process exit, then re-run worker-release for this Dispatch — once no pane is mounted the recorded claim is corrected and the terminal is closed. Inspect first with: ${inspect}. Do not substitute \`orca terminal close\`.`
    case 'background_surface':
      // Only the executable half: this reason is written while orchestration still owns the row, so
      // release keeps its authority and one retry really does close it. The "must be retired by
      // Dispatch settlement" sentence belonged to rows this reason never covers (see
      // `retainedReason()`), and mixing the two made the advice depend on which row you held.
      return `This terminal was created on a surface Orca could not make discoverable${surface === 'undiscoverable' ? ' (recorded at worker-start)' : ''}, so it is not a user takeover. Inspect with: ${inspect} — then retry worker-release to close it; if the close still cannot be proven the receipt reports \`release_unknown\` rather than a fake settlement.`
    case 'identity_unproven':
      return `The recorded terminal identity could not be re-proven, so nothing was closed. Inspect with: ${inspect} — then retry worker-release with a fresh request ID once the terminal inventory has caught up. Never substitute a broad terminal close.`
    case 'worker_state_unproven':
      // No retry, because none can succeed: the worker state is final, so every release path answers
      // with this same receipt. The honest next step is settlement-scoped, and it explicitly is not a
      // close — a close is neither a settlement nor a release (issue #69, W11 §4).
      return `This Dispatch's worker was stopped or abandoned, so release cannot retire its terminal: release is post-completion cleanup, the worker state is final, and re-running worker-release returns this same receipt. The recorded terminal has no host evidence behind it, so treat the row as retired by settlement: report the Dispatch to the orchestration owner to reconcile it by hand, and retirement lists the terminal as a residual. Inspect with: ${inspect}. Do not substitute \`orca terminal close\` — closing the terminal would destroy the evidence without settling anything.`
    case 'user_requested':
      return `You retained this terminal explicitly. Release it by running worker-release for this Dispatch when you are done with it; inspect with ${inspect}.`
    case 'no_owned_resource':
      return `This Dispatch owns no terminal resource, so there is nothing left to close. Inspect with: ${inspect}.`
    case 'ownership_transferred':
      return `A later Dispatch owns this terminal now; release it from that Dispatch instead. Inspect with: ${inspect}.`
    case 'external_terminal':
    case 'legacy_ambiguous':
      return `This terminal predates or sits outside orchestration custody, so release will not close it. Inspect with: ${inspect} to decide whether it is still needed; it is not evidence that this Dispatch's process is live.`
    case 'federation_unsupported':
      return `The owning peer host does not support remote release, so the terminal must be released on that host. Inspect with: ${inspect}.`
  }
}
