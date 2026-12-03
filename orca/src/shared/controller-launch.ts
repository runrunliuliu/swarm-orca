/**
 * Native controller launch identity (`orchestration.controller-launch.v1`).
 *
 * A Peer controller is a deterministic program, not a TUI agent: it has no agent hook to attest its
 * own launch, so the old supported ways to obtain orchestration caller proof (a TUI agent launch, or
 * a hook row) do not apply to it. This contract is the fourth, explicit way: the host mints a launch
 * secret for the controller terminal, persists only its hash together with the pane identity that
 * owns it, and may restore that identity after a runtime restart on the same PTY — without any agent
 * hook and without rebinding across incarnations, panes, worktrees or host scopes.
 *
 * Scope discipline: this is a launch role, not a second Run authority. A controller may only create
 * a strict Run under a start grant (`runCreateGranted`); `runCreateStrict` stays Coordinator-only. It never
 * becomes a Dispatch assignee, produces no model/agent-status events and occupies no
 * `grant.maxWorkers` slot, because a Dispatch slot counts Workers, not terminals.
 */

export const CONTROLLER_LAUNCH_RUNTIME_CAPABILITY = 'orchestration.controller-launch.v1'

/** The only version a client may send today; an unknown version is refused, never coerced. */
export const CONTROLLER_LAUNCH_SCHEMA_VERSION = 1 as const

/** Versioned `terminal.create` member that opts a create into the controller launch role. */
export type ControllerLaunchRequest = {
  schemaVersion: typeof CONTROLLER_LAUNCH_SCHEMA_VERSION
}

/**
 * The durable half of a controller launch: everything needed to re-derive the caller proof on the
 * same PTY after the runtime restarts. The secret itself is only ever in the controller's env.
 */
export type ControllerLaunchRegistration = {
  paneKey: string
  worktreeId: string
  incarnationId: string
  launchTokenHash: string
  hostScope: ControllerLaunchHostScope
}

export type ControllerLaunchHostScope =
  | { kind: 'local'; hostId: string }
  | { kind: 'ssh'; targetId: string }
  | { kind: 'wsl'; hostId: string; distro: string }

/** Which orchestration role a verified terminal caller holds. */
export type OrchestrationLaunchRole = 'coordinator' | 'controller'

/**
 * An older host strips `controllerLaunch` and would spawn a bare shell that never holds caller
 * proof; the client refuses before sending, and a host that cannot mint the role refuses rather
 * than degrading.
 */
export const CONTROLLER_LAUNCH_UNSUPPORTED_CODE = 'controller_launch_unsupported'
/** A controller tried to create a strict Run: only a start grant may bind a controller. */
export const CONTROLLER_REQUIRES_START_GRANT_CODE = 'controller_requires_start_grant'
/** A controller authorization exists but its pane/incarnation/worktree/host scope does not match. */
export const CONTROLLER_IDENTITY_UNRECOVERABLE_CODE = 'controller_identity_unrecoverable'
