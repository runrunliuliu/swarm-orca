import type { OrchestrationDb } from '../../../../orchestration/db'
import type {
  WorkerTerminalArchiveKind,
  WorkerTerminalArchiveStatus,
  WorkerTerminalResourceRow,
  WorkerTerminalRetainedReason,
  WorkerTerminalSurface
} from '../../../../orchestration/worker-terminal-ownership'
import {
  isWorkerTerminalRetainedReason,
  retainedRecovery,
  workerTerminalSurfaceFromEffects
} from '../../../../orchestration/worker-terminal-ownership'
import {
  captureWorkerOutputArchive,
  summarizeWorkerOutputArchive
} from '../../../../orchestration/worker-output-archive'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import { describeUnconfirmedAgentStop } from '../../../../../../shared/pty-liveness-verdict'
import { inspectWorkerTerminal } from './worker-observation'
import { orchestrationTimestampToMs } from './worker-output'
import { archiveSummary } from './worker-terminal-resource-presentation'
import { classifyWorkerTerminalCloseError } from './worker-release-close-error'
import { workerTerminalLeaseIsCurrent } from './worker-terminal-release-lease'
import { resolveStructuredWorkerForDispatch } from '../../orchestration-structured-worker-lifecycle'
import { stopStructuredWorkerForRelease } from './structured-worker-release-stop'
import { isStructuredWorkerHandle } from '../../../../structured-worker-identity'

export {
  archiveSummary,
  exposeWorkerTerminalResource
} from './worker-terminal-resource-presentation'

export type WorkerReleaseReceipt = {
  dispatchId: string
  state: 'released' | 'already_released' | 'retained' | 'release_pending' | 'release_unknown'
  reason?: WorkerTerminalRetainedReason
  processAction: 'closed_agent_terminal' | 'closed_exited_terminal' | 'none'
  archive: { source: string | null; status: string | null } | null
  recovery?: string
  lastError?: string
}

type WorkerTerminalReleaseArgs = {
  runtime: OrcaRuntimeService
  db: OrchestrationDb
  dispatchId: string
  resource: WorkerTerminalResourceRow
  mode?: 'interactive' | 'recovery'
}

type ActiveWorkerTerminalRelease = {
  promise: Promise<WorkerReleaseReceipt>
  recoveryRequested: boolean
}

const activeReleaseByRuntime = new WeakMap<
  OrcaRuntimeService,
  Map<string, ActiveWorkerTerminalRelease>
>()

// Completes a durably requested release: re-prove exact identity, freeze output, close only the
// exact agent terminal, settle. Shared between the RPC method and the startup reconciler.
export function completeWorkerTerminalRelease(
  args: WorkerTerminalReleaseArgs
): Promise<WorkerReleaseReceipt> {
  let activeByResource = activeReleaseByRuntime.get(args.runtime)
  if (!activeByResource) {
    activeByResource = new Map()
    activeReleaseByRuntime.set(args.runtime, activeByResource)
  }
  const active = activeByResource.get(args.resource.id)
  if (active) {
    active.recoveryRequested ||= args.mode === 'recovery'
    return active.promise
  }
  const activeRelease = {
    recoveryRequested: args.mode === 'recovery'
  } as ActiveWorkerTerminalRelease
  const release = completeWorkerTerminalReleaseOnce(args)
    .then((receipt) => {
      if (activeRelease.recoveryRequested) {
        args.db.recordWorkerTerminalRecoveryAttempt(args.resource.id)
      }
      return receipt
    })
    .finally(() => {
      if (activeByResource?.get(args.resource.id) === activeRelease) {
        activeByResource.delete(args.resource.id)
      }
    })
  activeRelease.promise = release
  activeByResource.set(args.resource.id, activeRelease)
  return release
}

async function completeWorkerTerminalReleaseOnce(
  args: WorkerTerminalReleaseArgs
): Promise<WorkerReleaseReceipt> {
  const { runtime, db, dispatchId, resource } = args
  if (isStructuredWorkerHandle(resource.terminal_handle)) {
    // Observation and archive capture both read the structured host, and after a restart nothing
    // has installed it yet — the startup recovery reconciler runs exactly this path. Installing it
    // here is what lets the release see the session instead of reporting it unreadable.
    //
    // NOT yet handled, and deliberately follow-up: rebinding a restarted runtime to a structured
    // worker's redrive subscription. Until that exists, a worker that survives a restart has its
    // parked mail wait for the next arrival rather than a settle edge.
    await runtime.ensureStructuredAgentSessionHost().catch((error: unknown) => {
      console.warn(
        '[orchestration] structured host install failed before release',
        dispatchId,
        error
      )
    })
  }
  const worker = db.getWorkerDispatch(dispatchId)
  // Read once, before any branch: what `worker-start` recorded about this terminal's surface is
  // durable evidence that decides whether a retained reason may name a user takeover.
  const surface = workerTerminalSurfaceFromEffects(worker?.effects, resource.terminal_handle)
  // Identity loss is the one arm reachable from four places; keep its receipt in one place so the
  // honest reason and the way out cannot drift between them.
  const retainedIdentity = (): WorkerReleaseReceipt =>
    retainedReceipt(
      dispatchId,
      db.revertWorkerTerminalReleaseToRetained(resource.id, 'identity_unproven'),
      'identity_unproven',
      surface
    )
  if (!worker || worker.agent_terminal_handle !== resource.terminal_handle) {
    return retainedIdentity()
  }
  const observation = await inspectWorkerTerminal(runtime, db, dispatchId)
  // The live handle to act on: the durable one, or a handle re-minted from the recorded process
  // incarnation when the durable handle went stale (inspectWorkerTerminal proved it live).
  const terminalHandle = observation.terminalHandle ?? resource.terminal_handle
  if (observation.status === 'identity_changed') {
    return retainedIdentity()
  }
  if (observation.status === 'missing' || observation.status === 'unattached') {
    // Re-resolution by process incarnation (inspectWorkerTerminal) already failed, so no live PTY
    // carries this worker's exact incarnation. If that incarnation is provably gone, settle
    // released BEFORE the recovery defer: proof of death outranks deferral, so a provably-exited
    // worker never languishes in release_pending across recovery passes.
    if (resource.process_incarnation) {
      const processLiveness = await runtime.inspectTerminalProcessIncarnationLiveness(
        resource.process_incarnation,
        resource.host_scope
      )
      if (processLiveness === 'exited') {
        // Prefer incarnation-fenced settle (dispatch relation + process_incarnation CAS).
        const reconciled = db.settleDeadWorkerTerminalRelease({
          requestingDispatchId: dispatchId,
          resourceId: resource.id,
          processIncarnation: resource.process_incarnation
        })
        if (reconciled.disposition === 'released') {
          runtime.notifyMessageArrived(`dispatch:${dispatchId}`, 'status')
          return {
            dispatchId,
            state: 'released',
            processAction: 'none',
            archive: archiveSummary(reconciled.resource)
          }
        }
        // settleDead retains when the archive is still mandatory and missing (e.g. requested but
        // never committed). Do NOT plain-settle: that would discard output and break recovery's
        // "archive is mandatory" invariant. Fall through to recovery pending / unknown instead.
      }
    }
    if (args.mode === 'recovery') {
      // No death certificate yet: inventory may still be incomplete during startup/reconnect
      // discovery, so defer instead of guessing.
      return {
        dispatchId,
        state: 'release_pending',
        processAction: 'none',
        archive: archiveSummary(resource),
        recovery:
          'The recorded terminal has not been rediscovered yet; recovery will retry after the next terminal inventory.'
      }
    }
    // Why: the handle resolves nowhere, but the PTY could have been re-homed after a restart —
    // claiming released would hide a live process; only an exact observation may settle it.
    const unknown = db.markWorkerTerminalReleaseUnknown(
      resource.id,
      'The recorded terminal no longer resolves; whether its process is gone cannot be proven.'
    )
    return {
      dispatchId,
      state: 'release_unknown',
      processAction: 'none',
      archive: archiveSummary(unknown),
      lastError: unknown.release_error ?? undefined,
      recovery: releaseUnknownRecovery(dispatchId)
    }
  }

  if (!workerTerminalLeaseIsCurrent(runtime, db, dispatchId, resource, terminalHandle)) {
    return retainedIdentity()
  }
  const archive = db.getWorkerTerminalArchive(dispatchId)
  let archiveSource = resource.archive_source as 'transcript' | 'terminal' | null
  let archiveStatus: WorkerTerminalArchiveStatus | null = resource.archive_status
  let capturedArchive: { kind: WorkerTerminalArchiveKind; content: string } | undefined
  const structured = resolveStructuredWorkerForDispatch(db, dispatchId)
  if (!archive) {
    const captured = await captureWorkerOutputArchive({
      runtime,
      dispatchId,
      terminalHandle,
      attachedAtMs: orchestrationTimestampToMs(worker.created_at),
      structuredWorker: structured
    })
    capturedArchive = { kind: captured.kind, content: JSON.stringify(captured.content) }
    archiveSource = captured.kind === 'terminal_tail' ? 'terminal' : 'transcript'
    archiveStatus = captured.status
  } else {
    const stored = summarizeWorkerOutputArchive(archive)
    archiveSource ??= stored.source
    archiveStatus ??= stored.status
  }
  const releasing = db.commitWorkerTerminalArchiveForRelease({
    dispatchId,
    resourceId: resource.id,
    ...capturedArchive,
    archiveSource,
    archiveStatus: archiveStatus === 'empty' ? 'empty' : 'captured'
  })
  if (releasing.ownership_state !== 'owned' || releasing.release_state !== 'releasing') {
    return retainedReceipt(dispatchId, releasing, retainedReason(releasing), surface)
  }
  if (!workerTerminalLeaseIsCurrent(runtime, db, dispatchId, releasing, terminalHandle)) {
    return retainedIdentity()
  }

  try {
    if (structured) {
      return await stopStructuredWorkerForRelease({
        structured,
        dispatchId,
        resource,
        runtime,
        db,
        archiveSource,
        archiveStatus
      })
    }
    const close = await runtime.closeTerminal(terminalHandle)
    if (!close.ptyKilled) {
      const reason = describeUnconfirmedAgentStop(close)
      const unknown = db.markWorkerTerminalReleaseUnknown(resource.id, reason)
      return {
        dispatchId,
        state: 'release_unknown',
        processAction: 'closed_agent_terminal',
        archive: { source: archiveSource, status: archiveStatus },
        lastError: unknown.release_error ?? reason,
        recovery: releaseUnknownRecovery(dispatchId)
      }
    }
  } catch (error) {
    const closeError = classifyWorkerTerminalCloseError(error)
    const reason = closeError.reason
    // A close that finds nothing to close is this release's goal once the host certified the
    // exit; anything else keeps the record open for recovery.
    if (!(closeError.alreadyGone && observation.status === 'exited')) {
      if (closeError.transient) {
        // Durable intent exists; the owning endpoint is temporarily unreachable. Recovery retries.
        return {
          dispatchId,
          state: 'release_pending',
          processAction: 'none',
          archive: { source: archiveSource, status: archiveStatus },
          lastError: reason,
          recovery:
            'The owning endpoint is temporarily unavailable; recovery will retry this release after reconnect without another coordinator decision.'
        }
      }
      const unknown = db.markWorkerTerminalReleaseUnknown(resource.id, reason)
      return {
        dispatchId,
        state: 'release_unknown',
        processAction: 'none',
        archive: { source: archiveSource, status: archiveStatus },
        lastError: unknown.release_error ?? reason,
        recovery: releaseUnknownRecovery(dispatchId)
      }
    }
  }
  const released = db.settleWorkerTerminalRelease(resource.id)
  runtime.notifyMessageArrived(`dispatch:${dispatchId}`, 'status')
  return {
    dispatchId,
    state: 'released',
    processAction:
      observation.status === 'exited' ? 'closed_exited_terminal' : 'closed_agent_terminal',
    archive: archiveSummary(released)
  }
}

export function releaseUnknownRecovery(dispatchId: string): string {
  return `Inspect with: orca orchestration worker-show --dispatch ${dispatchId} --json — then retry worker-release with a fresh request ID (omit --retry-request to let the CLI generate one). Reusing the prior request ID only replays this release_unknown receipt. Never substitute a broad terminal close.`
}

/** The one retained-receipt shape: nothing was closed, and the caller is told how to get out. */
function retainedReceipt(
  dispatchId: string,
  resource: WorkerTerminalResourceRow,
  reason: WorkerTerminalRetainedReason,
  surface: WorkerTerminalSurface
): WorkerReleaseReceipt {
  return {
    dispatchId,
    state: 'retained',
    reason,
    processAction: 'none',
    archive: archiveSummary(resource),
    recovery: retainedRecovery(dispatchId, reason, surface)
  }
}

/**
 * The reason a retained receipt reports: the row's own label, nothing inferred from the surface.
 *
 * Why the surface is not consulted here: relabelling a recorded takeover as `background_surface`
 * because creation could not put the terminal in a tab produced a receipt whose recovery ("retry
 * worker-release to close it") the row could never honour — `user_owned` is not releasable, so the
 * retry returned the same receipt forever. The surface fact now lives where it can be acted on: on
 * the row (`user_takeover_adopted`), and in the recovery text of the takeover itself.
 */
function retainedReason(resource: WorkerTerminalResourceRow): WorkerTerminalRetainedReason {
  // Why the guard: the column is a plain `string | null`, so reading it unasserted means proving
  // it is a label this build knows. A row written by a newer build (or edited by hand) falls back
  // to the ownership fact instead of being echoed into a receipt as a reason nothing can act on.
  const recorded = isWorkerTerminalRetainedReason(resource.retained_reason)
    ? resource.retained_reason
    : null
  return (
    recorded ?? (resource.ownership_state === 'user_owned' ? 'user_takeover' : 'identity_unproven')
  )
}
