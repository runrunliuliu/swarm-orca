import type { RuntimeClientTarget } from '@/runtime/runtime-client-target'
import { callRuntimeRpc, RuntimeRpcCallError } from '@/runtime/runtime-rpc-client'
import {
  composePeerTrial,
  type PeerTrialComposition,
  type PeerTrialSelection
} from '../../../shared/peer-trial-compose'
import {
  parsePeerLaunchProfile,
  type PeerLaunchProfile,
  type PeerLaunchProfileIssue
} from '../../../shared/peer-trial-launch-profile'
import type { PeerLaunchBlock, PeerLaunchReceiptRecord } from '../../../shared/peer-launch-receipts'
import {
  PEER_TRIAL_ERROR_CODES,
  type PeerTrialErrorCode
} from '../../../shared/orchestration-peer-codes'
import {
  PEER_TRIAL_RUNTIME_CAPABILITY,
  PEER_TRIAL_SCHEMA_VERSION,
  type PeerTrialLaunchResult,
  type PeerTrialStatusResult
} from '../../../shared/peer-trial'
import { ORCHESTRATION_BOARD_RUNTIME_CAPABILITY } from '../../../shared/protocol-version'
import { sha256HexForClient } from '../../../shared/peer-trial-canonical'
import { CONTROLLER_LAUNCH_RUNTIME_CAPABILITY } from '../../../shared/controller-launch'
import { translate } from '@/i18n/i18n'

/**
 * The composer → `orchestration.peer.v1` launch adapter (D6, #141).
 *
 * It holds no authority of its own: it reads the host profile the operator configured, checks the
 * capabilities the launch needs, composes the frozen plan, and submits it. The bridge remains the
 * authority for every refusal (plan, paths, pinned files, controller role), so a bug here can only
 * *add* a refusal, never widen what a launch may do. Nothing in this module knows about a terminal,
 * a controller token, a provider key or a model profile beyond the profile's pin label.
 */

export type PeerLaunchCallRpc = <TResult>(
  target: RuntimeClientTarget,
  method: string,
  params?: unknown,
  options?: { timeoutMs?: number }
) => Promise<TResult>

export type PeerLaunchProfileLoad =
  | { state: 'loaded'; profile: PeerLaunchProfile }
  | { state: 'blocked'; block: PeerLaunchBlock }

export const PEER_LAUNCH_PROFILE_MAX_BYTES = 120_000

/**
 * Parse the profile document the operator saved in Settings.
 *
 * Why settings hold the document and not a path: reading an arbitrary file from the renderer is
 * containment-checked (`fs:readFile` only reaches registered roots) and a paired runtime has no
 * arbitrary-path read at all, so a path field would either fail outside a workspace or need new
 * native authority this UI issue is not allowed to add. The document is plain data: the bridge
 * still validates every path and pinned file on the execution host, which is the authority.
 */
export function loadPeerLaunchProfile(args: { storedProfile: unknown }): PeerLaunchProfileLoad {
  const text = typeof args.storedProfile === 'string' ? args.storedProfile.trim() : ''
  if (text.length === 0) {
    return {
      state: 'blocked',
      block: {
        code: 'profile_not_configured',
        message: translate(
          'components.runs.peer.profileNotConfigured',
          'No Peer launch profile is saved in Settings → Orchestration. The composer never invents a task, a grant, a budget or a deadline.'
        )
      }
    }
  }
  if (text.length > PEER_LAUNCH_PROFILE_MAX_BYTES) {
    return {
      state: 'blocked',
      block: {
        code: 'profile_invalid',
        message: translate(
          'components.runs.peer.profileTooLarge',
          'The saved profile is larger than the {{value0}}-byte bound.',
          { value0: String(PEER_LAUNCH_PROFILE_MAX_BYTES) }
        )
      }
    }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    return {
      state: 'blocked',
      block: {
        code: 'profile_invalid',
        message: translate(
          'components.runs.peer.profileNotJson',
          'The saved Peer launch profile is not JSON.'
        )
      }
    }
  }
  const parsed = parsePeerLaunchProfile(raw)
  if (!parsed.ok) {
    return { state: 'blocked', block: profileInvalidBlock(parsed.issues) }
  }
  return { state: 'loaded', profile: parsed.profile }
}

function profileInvalidBlock(issues: PeerLaunchProfileIssue[]): PeerLaunchBlock {
  return {
    code: 'profile_invalid',
    message: translate(
      'components.runs.peer.profileNotUsable',
      'The saved Peer launch profile is not usable as written.'
    ),
    issues
  }
}

/**
 * The capabilities a launch needs, read fresh from the host that would run it.
 *
 * `status.get` is the same advertisement the bridge gates on, so a host that would refuse
 * `peer_controller_unsupported` is refused here first, with the missing capability named. This is a
 * pre-check only: the bridge still decides.
 */
export async function peerLaunchMissingCapabilities(args: {
  target: RuntimeClientTarget
  boardEnabled: boolean
  callRpc?: PeerLaunchCallRpc
}): Promise<string[]> {
  const callRpc = args.callRpc ?? (defaultCallRpc as PeerLaunchCallRpc)
  let capabilities: string[] = []
  try {
    const status = await callRpc<{ capabilities?: string[] }>(
      args.target,
      'status.get',
      undefined,
      {
        timeoutMs: 15_000
      }
    )
    capabilities = status.capabilities ?? []
  } catch {
    // An unreachable host is not "capable": report the peer capability itself as missing rather
    // than letting the submit path discover it after the confirm step.
    return [PEER_TRIAL_RUNTIME_CAPABILITY]
  }
  const required = [PEER_TRIAL_RUNTIME_CAPABILITY, CONTROLLER_LAUNCH_RUNTIME_CAPABILITY]
  if (args.boardEnabled) {
    required.push(ORCHESTRATION_BOARD_RUNTIME_CAPABILITY)
  }
  return required.filter((capability) => !capabilities.includes(capability))
}

async function defaultCallRpc<TResult>(
  target: RuntimeClientTarget,
  method: string,
  params?: unknown,
  options?: { timeoutMs?: number }
): Promise<TResult> {
  return callRuntimeRpc<TResult>(target, method, params, options)
}

export type PeerLaunchResult =
  | { ok: true; receipt: PeerLaunchReceiptRecord; result: PeerTrialLaunchResult }
  | { ok: false; block: PeerLaunchBlock }

/**
 * Compose + submit one launch.
 *
 * The same choices always produce the same plan hash and the same idempotency key, so a duplicate
 * click (or a retry after a lost response) reconciles to one launch: the bridge answers
 * `effectsApplied: false` with the original `launchId`. The receipt therefore also records a replay,
 * because "this trial was accepted" is true either way.
 */
export async function launchPeerTrial(args: {
  target: RuntimeClientTarget
  profile: PeerLaunchProfile
  profileId: string
  selection: PeerTrialSelection
  callRpc?: PeerLaunchCallRpc
  nowMs?: number
}): Promise<PeerLaunchResult> {
  const composed = composePeerTrial({
    profile: args.profile,
    selection: args.selection,
    ...(args.nowMs === undefined ? {} : { nowMs: args.nowMs })
  })
  if (!composed.ok) {
    return {
      ok: false,
      block: {
        code: 'selection_invalid',
        message: translate(
          'auto.lib.peer.launch.client.25dbfae96d',
          'These choices cannot be launched as written.'
        ),
        issues: composed.issues
      }
    }
  }
  const callRpc = args.callRpc ?? (defaultCallRpc as PeerLaunchCallRpc)
  const missing = await peerLaunchMissingCapabilities({
    target: args.target,
    boardEnabled: args.selection.boardEnabled,
    callRpc
  })
  if (missing.length > 0) {
    return {
      ok: false,
      block: {
        code: 'capability_missing',
        message: translate(
          'auto.lib.peer.launch.client.efb4fca830',
          'The execution host does not advertise what a Peer trial needs, so nothing was started.'
        ),
        missing
      }
    }
  }
  const composition: PeerTrialComposition = composed.composition
  const request = {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    plan: composition.plan,
    planSha256: composition.planSha256,
    workingDir: args.profile.launch.workingDir,
    archiveDir: args.profile.launch.archiveDir,
    authorization: { refs: args.profile.launch.authorization.refs },
    idempotencyKey: composition.idempotencyKey
  }
  try {
    const result = await callRpc<PeerTrialLaunchResult>(
      args.target,
      'orchestration.peerLaunch',
      request,
      { timeoutMs: 60_000 }
    )
    if (result.state === 'launch_failed') {
      // A replay of a launch whose scheduler spawn failed answers `launch_failed` with
      // `effectsApplied: false` instead of throwing. Treating it as accepted would write a receipt
      // and navigate to Runs for a trial that never started, so report the recorded failure.
      return {
        ok: false,
        block: {
          code: 'launch_failed',
          message:
            `The recorded launch ${result.launchId} failed to start; replaying the same request ` +
            'reports that failure instead of starting a trial.'
        }
      }
    }
    const acceptedAt = result.launchReceipt?.recordedAt ?? new Date().toISOString()
    return {
      ok: true,
      result,
      receipt: {
        launchId: result.launchId,
        planSha256: result.planSha256,
        trialId: composition.summary.trialId,
        workingDir: args.profile.launch.workingDir,
        archiveDir: args.profile.launch.archiveDir,
        peers: composition.summary.counts.peers,
        runs: composition.summary.counts.runs,
        worktrees: composition.summary.counts.worktrees,
        workerLimit: composition.summary.counts.workerLimit,
        boardEnabled: composition.plan.board.enabled,
        evaluator: composition.summary.evaluatorLabel,
        acceptedAt,
        profileId: args.profileId
      }
    }
  } catch (error) {
    return { ok: false, block: launchErrorBlock(error) }
  }
}

const PEER_TRIAL_ERROR_CODE_SET = new Set<string>(Object.values(PEER_TRIAL_ERROR_CODES))

/** Keep a bridge refusal's own code; a transport error is not a peer refusal. */
function asPeerTrialErrorCode(code: string): PeerTrialErrorCode | null {
  return PEER_TRIAL_ERROR_CODE_SET.has(code) ? (code as PeerTrialErrorCode) : null
}

/** A refusal is the bridge's own code; a transport failure is not the same fact. */
function launchErrorBlock(error: unknown): PeerLaunchBlock {
  if (error instanceof RuntimeRpcCallError) {
    const native = asPeerTrialErrorCode(error.code)
    return native
      ? { code: native, message: error.message }
      : { code: 'selection_invalid', message: `${error.code}: ${error.message}` }
  }
  return {
    code: 'selection_invalid',
    message: error instanceof Error ? error.message : 'The launch request failed.'
  }
}

/** `peerStatus`, read-only. Kept here so the Runs view does not re-implement transport rules. */
export async function readPeerTrialStatus(args: {
  target: RuntimeClientTarget
  launchId: string
  callRpc?: PeerLaunchCallRpc
}): Promise<{ status: PeerTrialStatusResult } | { error: unknown }> {
  const callRpc = args.callRpc ?? (defaultCallRpc as PeerLaunchCallRpc)
  try {
    const status = await callRpc<PeerTrialStatusResult>(
      args.target,
      'orchestration.peerStatus',
      { schemaVersion: PEER_TRIAL_SCHEMA_VERSION, launchId: args.launchId },
      { timeoutMs: 15_000 }
    )
    return { status }
  } catch (error) {
    return { error }
  }
}

/**
 * `peerStop` accepts a request; it does not report quiescence (M0 §8.1). The reason is required, so
 * the Runs view cannot send an empty declaration, and the key is derived from the request body so a
 * repeated click replays the same stop instead of appending a second request.
 */
export async function requestPeerTrialStop(args: {
  target: RuntimeClientTarget
  launchId: string
  reason: string
  callRpc?: PeerLaunchCallRpc
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const reason = args.reason.trim()
  if (reason.length === 0) {
    return {
      ok: false,
      message: translate(
        'auto.lib.peer.launch.client.4546b4f72e',
        'A stop request must record why it was made.'
      )
    }
  }
  const callRpc = args.callRpc ?? (defaultCallRpc as PeerLaunchCallRpc)
  const idempotencyKey = `peer-stop-${sha256HexForClient(`${args.launchId}\n${reason}`).slice(0, 48)}`
  try {
    await callRpc(args.target, 'orchestration.peerStop', {
      schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
      launchId: args.launchId,
      reason,
      idempotencyKey
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}
