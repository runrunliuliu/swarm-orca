// @ts-nocheck -- mechanically split from OrcaRuntimeService; behavior is covered by AST equivalence and characterization tests.
import { createHash, randomUUID } from 'node:crypto'
import { OrcaRuntimeWithVerifyOrchestrationCompatibilityCaller } from './orca-runtime-verify-orchestration-compatibility-caller'
import type { RuntimePtyWorktreeRecord } from './runtime-terminal-state-records'
import type { TerminalCreateOptions } from './runtime-terminal-contracts'
import type { TuiAgent } from '../../shared/tui-agent'
import { copySleepingAgentLaunchConfig } from './orca-runtime-create-terminal-dependencies'
import { recordPtySurface, spawnSurfaceClaimSequence } from './pty-recorded-surface-topology'
import { OrchestrationError } from './orchestration/orchestration-error'
import {
  CONTROLLER_LAUNCH_UNSUPPORTED_CODE,
  CONTROLLER_IDENTITY_UNRECOVERABLE_CODE,
  type ControllerLaunchRegistration,
  type OrchestrationLaunchRole
} from '../../shared/controller-launch'

type ControllerLaunchResolution =
  | { status: 'none' }
  | { status: 'registered'; registration: ControllerLaunchRegistration }
  | { status: 'unrecoverable'; registration: ControllerLaunchRegistration }

/** Cached answer for one live PTY; `identity` changes when the PTY incarnates again. */
type CachedControllerLaunch = { identity: string; resolution: ControllerLaunchResolution }

function ptyIdentity(pty: RuntimePtyWorktreeRecord): string {
  return `${pty.ptyId}|${pty.incarnationId ?? ''}|${pty.paneKey ?? ''}|${pty.worktreeId}`
}

function unsupportedRefusal(reason: string, worktreeId: string | null): OrchestrationError {
  return new OrchestrationError(CONTROLLER_LAUNCH_UNSUPPORTED_CODE, reason, { worktreeId })
}

/**
 * Native controller launch identity (`orchestration.controller-launch.v1`).
 *
 * A controller is a deterministic non-agent program. It has no agent hook and no TUI launch
 * authority, so its caller proof comes from a durable registration: the launch secret's hash,
 * bound to the pane, worktree, incarnation and host scope that were live when it was minted. The
 * only permitted recovery is the same PTY, same incarnation, same host scope, same pane and the
 * same secret — checked as one tuple, with no partial credit and no hook fallback.
 */
export class OrcaRuntimeWithControllerLaunchAuthority extends OrcaRuntimeWithVerifyOrchestrationCompatibilityCaller {
  /**
   * Resolutions are cached per live PTY identity, negative ones included: `verify` runs on every
   * orchestration call, and an ordinary shell must not cost a database read each time. The identity
   * key changes when the PTY incarnates again, and only this runtime writes a registration for a
   * PTY it owns, so a cached `none` cannot hide a later registration on the same incarnation.
   */
  private controllerLaunchRegistrationsByPtyId = new Map<string, CachedControllerLaunch>()

  /** Refuse a controller create on any lane that cannot mint and persist its identity. */
  protected assertControllerLaunchLane(
    opts: TerminalCreateOptions,
    shouldCreateInBackground: boolean,
    worktreeSelector: string | undefined
  ): void {
    if (!opts.controllerLaunch || shouldCreateInBackground) {
      return
    }
    throw unsupportedRefusal(
      'A controller terminal must be created as a runtime-owned background terminal; a renderer-backed or focused create cannot carry the controller launch identity.',
      worktreeSelector ?? null
    )
  }

  /**
   * Record the launch identity of a terminal that has just been registered: title, sleeping-launch
   * config, and either the agent launch token or the controller registration. A controller records
   * no agent token — `launchToken`/`launchAgent` are the TUI-agent identity it must not claim.
   */
  protected recordSpawnedTerminalIdentity(args: {
    pty: RuntimePtyWorktreeRecord | null
    tabId: string
    paneKey: string
    title: string | undefined
    controllerLaunch: boolean
    launchToken: string | undefined
    launchAgent: TuiAgent | undefined
    adoptedStablePane: boolean
    effectiveLaunchConfig: TerminalCreateOptions['launchConfig']
  }): void {
    const { pty } = args
    if (pty) {
      pty.runtimeSessionOwned = true
      if (!args.adoptedStablePane) {
        if (args.title) {
          const observedAt = this.nextTitleObservationSequence()
          pty.title = args.title
          pty.titleUpdatedAt = observedAt
          this.setPtyManagementTitleFromObservedTitle(pty, args.title, observedAt)
        } else {
          pty.title = null
          pty.titleUpdatedAt = null
        }
        pty.launchConfig = args.effectiveLaunchConfig
          ? copySleepingAgentLaunchConfig(args.effectiveLaunchConfig)
          : null
        pty.launchToken = args.controllerLaunch ? null : (args.launchToken ?? null)
        pty.launchIncarnationId =
          !args.controllerLaunch && args.launchToken ? pty.incarnationId : null
        pty.launchAgent = args.controllerLaunch ? null : (args.launchAgent ?? null)
      }
      recordPtySurface(pty, args.tabId, args.paneKey, spawnSurfaceClaimSequence(this.graphSequence))
    }
    if (args.controllerLaunch && args.launchToken) {
      this.persistControllerLaunchAuthorization(pty, args.launchToken)
    }
  }

  /**
   * A controller always mints its own secret: an identity-bearing launch must never accept a
   * caller-chosen one, or a replay could substitute another process's token.
   */
  protected resolveTerminalLaunchToken(launchOpts: TerminalCreateOptions): {
    controllerLaunch: boolean
    launchToken: string | undefined
  } {
    const controllerLaunch = launchOpts.controllerLaunch !== undefined
    if (controllerLaunch) {
      return { controllerLaunch, launchToken: randomUUID() }
    }
    return {
      controllerLaunch,
      launchToken: launchOpts.launchConfig ? (launchOpts.launchToken ?? randomUUID()) : undefined
    }
  }

  /**
   * Record the launch identity a PTY may present. A controller records no agent launch token:
   * `launchToken`/`launchAgent` are the TUI-agent identity this pane would otherwise claim.
   */
  protected recordPtyLaunchIdentity(
    pty: RuntimePtyWorktreeRecord,
    args: { controllerLaunch: boolean; launchToken: string | undefined; launchAgent: unknown }
  ): void {
    pty.launchToken = args.controllerLaunch ? null : (args.launchToken ?? null)
    pty.launchIncarnationId = !args.controllerLaunch && args.launchToken ? pty.incarnationId : null
    pty.launchAgent = args.controllerLaunch ? null : (args.launchAgent ?? null)
  }

  /**
   * Persist the controller registration for a freshly spawned terminal.
   *
   * Called after the PTY is registered, because the recovery tuple includes the incarnation the
   * spawn only just reported. Until this commits the terminal is an ordinary one: a crash in that
   * window costs the controller its identity (fail closed) rather than granting a substitute.
   */
  protected persistControllerLaunchAuthorization(
    pty: RuntimePtyWorktreeRecord | null,
    launchToken: string
  ): void {
    const hostScope = pty ? this.getOrchestrationCompatibilityHostScope(pty) : null
    if (!pty?.paneKey || !pty.incarnationId || !hostScope) {
      throw unsupportedRefusal(
        'This execution host cannot establish a durable controller identity for the created terminal (no pane incarnation or host scope was reported). No controller authorization was recorded.',
        pty?.worktreeId ?? null
      )
    }
    const registration: ControllerLaunchRegistration = {
      paneKey: pty.paneKey,
      worktreeId: pty.worktreeId,
      incarnationId: pty.incarnationId,
      launchTokenHash: createHash('sha256').update(launchToken).digest('hex'),
      hostScope
    }
    this.getOrchestrationDb().recordControllerLaunchRegistration(registration)
    this.controllerLaunchRegistrationsByPtyId.set(pty.ptyId, {
      identity: ptyIdentity(pty),
      resolution: { status: 'registered', registration }
    })
  }

  /** Drop the registration with the terminal that owned it; a reused pane mints a fresh one. */
  protected retireControllerLaunchAuthorization(pty: RuntimePtyWorktreeRecord): void {
    const resolved = this.controllerLaunchRegistrationsByPtyId.get(pty.ptyId)
    this.controllerLaunchRegistrationsByPtyId.delete(pty.ptyId)
    // Only a pane that actually resolved a registration owns a row: an ordinary terminal exit must
    // not pay a database open just to delete nothing.
    if (!resolved || resolved.resolution.status === 'none' || !pty.paneKey || !pty.incarnationId) {
      return
    }
    // Why the incarnation and not just the pane: a peer runtime may already have registered the
    // replacement terminal on this pane, and retiring the old PTY must not erase its identity.
    this.getExistingOrchestrationDb()?.deleteControllerLaunchRegistration(
      pty.paneKey,
      pty.incarnationId
    )
  }

  /** Match the durable registration against the live PTY as one tuple, or name the loss. */
  protected resolveControllerLaunchRegistration(
    pty: RuntimePtyWorktreeRecord
  ): ControllerLaunchResolution {
    if (!pty.paneKey || !pty.incarnationId) {
      return { status: 'none' }
    }
    const identity = ptyIdentity(pty)
    const cached = this.controllerLaunchRegistrationsByPtyId.get(pty.ptyId)
    if (cached?.identity === identity) {
      return cached.resolution
    }
    this.controllerLaunchRegistrationsByPtyId.delete(pty.ptyId)
    let registration: ControllerLaunchRegistration | null = null
    try {
      registration =
        this.getExistingOrchestrationDb()?.readControllerLaunchRegistration(pty.paneKey) ?? null
    } catch {
      // Why not a refusal here: an unreadable record store cannot mint a proof either way. Falling
      // back to the ordinary answer refuses the caller with the same generic code, and one pane's
      // open failure must not make every plain shell terminal's orchestration unusable. A
      // controller is not silently trusted: without its record there is no hash to match.
      return { status: 'none' }
    }
    if (!registration) {
      const none: ControllerLaunchResolution = { status: 'none' }
      this.controllerLaunchRegistrationsByPtyId.set(pty.ptyId, { identity, resolution: none })
      return none
    }
    const hostScope = this.getOrchestrationCompatibilityHostScope(pty)
    const resolution: ControllerLaunchResolution =
      hostScope &&
      registration.paneKey === pty.paneKey &&
      registration.worktreeId === pty.worktreeId &&
      registration.incarnationId === pty.incarnationId &&
      this.orchestrationCompatibilityHostScopesEqual(registration.hostScope, hostScope)
        ? { status: 'registered', registration }
        : { status: 'unrecoverable', registration }
    this.controllerLaunchRegistrationsByPtyId.set(pty.ptyId, { identity, resolution })
    return resolution
  }

  /** Role of a live terminal caller; null when this handle names no live PTY. */
  getOrchestrationLaunchRole(terminalHandle: string): OrchestrationLaunchRole | null {
    const pty = this.getLivePtyForHandle(terminalHandle)?.pty ?? null
    if (!pty?.connected) {
      return null
    }
    return this.resolveControllerLaunchRegistration(pty).status === 'registered'
      ? 'controller'
      : 'coordinator'
  }

  /**
   * Refuse as `controller_identity_unrecoverable` when a controller registration exists for this
   * terminal's pane but its recovery tuple no longer matches the live PTY.
   */
  assertControllerIdentityRecoverable(terminalHandle: string): void {
    const pty = this.getLivePtyForHandle(terminalHandle)?.pty ?? null
    if (!pty) {
      return
    }
    const resolution = this.resolveControllerLaunchRegistration(pty)
    if (resolution.status !== 'unrecoverable') {
      return
    }
    throw new OrchestrationError(
      CONTROLLER_IDENTITY_UNRECOVERABLE_CODE,
      'The controller launch identity recorded for this pane no longer matches its live incarnation, worktree and host scope, so no orchestration action is authorized from this terminal. Start a new controller terminal.',
      {
        paneKey: resolution.registration.paneKey,
        recordedIncarnationId: resolution.registration.incarnationId,
        liveIncarnationId: pty.incarnationId
      }
    )
  }
}
