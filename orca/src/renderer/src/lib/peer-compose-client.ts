import type { RuntimeClientTarget } from '@/runtime/runtime-client-target'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import {
  PEER_COMPOSE_HOST_POLICY_ENV,
  PEER_COMPOSE_RUNTIME_CAPABILITY,
  type PeerComposeConfirmResult,
  type PeerComposeDraftBody,
  type PeerComposeDraftResult,
  type PeerComposeGap,
  type PeerComposeOptionsResult,
  type PeerComposeReviewResult
} from '../../../shared/peer-compose'
import { CONTROLLER_LAUNCH_RUNTIME_CAPABILITY } from '../../../shared/controller-launch'
import { PEER_TRIAL_RUNTIME_CAPABILITY } from '../../../shared/peer-trial'

/**
 * The renderer → `orchestration.peer-compose.v1` adapter (issue #168).
 *
 * It holds no authority: it submits a draft and the four choices a human made, and the execution
 * host resolves paths, hashes, grants, the scaffold and the archive root. The capability check
 * happens before the first call so an older host gets "this host cannot compose" instead of a
 * `method_not_found` discovered at confirm time.
 *
 * There is no fallback to the old `settings.peerLaunchProfile` path here: that document is imported
 * explicitly into a draft (a user action), never silently used as the launch source.
 */

export type PeerComposeCallRpc = <TResult>(
  target: RuntimeClientTarget,
  method: string,
  params?: unknown,
  options?: { timeoutMs?: number }
) => Promise<TResult>

export type PeerComposeCapabilityGap = PeerComposeGap & {
  code: 'capability_missing'
}

const REQUIRED_CAPABILITIES = [
  PEER_COMPOSE_RUNTIME_CAPABILITY,
  CONTROLLER_LAUNCH_RUNTIME_CAPABILITY,
  PEER_TRIAL_RUNTIME_CAPABILITY
] as const

export type PeerComposeOptionsLoad =
  | { state: 'loaded'; options: PeerComposeOptionsResult; gaps: PeerComposeGap[] }
  | { state: 'unsupported'; gaps: PeerComposeGap[] }
  | { state: 'unreachable'; gaps: PeerComposeGap[] }

async function defaultCallRpc<TResult>(
  target: RuntimeClientTarget,
  method: string,
  params?: unknown,
  options?: { timeoutMs?: number }
): Promise<TResult> {
  return callRuntimeRpc<TResult>(target, method, params, options)
}

/**
 * Ask the execution host what it can do.
 *
 * A host without `orchestration.peer-compose.v1` is `unsupported`, not "no draft yet": the two
 * need different copy, and the second one is not a reason to fall back to writing JSON by hand.
 */
export async function loadPeerComposeOptions(args: {
  target: RuntimeClientTarget
  callRpc?: PeerComposeCallRpc
  capabilities?: readonly string[]
}): Promise<PeerComposeOptionsLoad> {
  const callRpc = args.callRpc ?? defaultCallRpc
  const capabilities = args.capabilities ?? (await readCapabilities(args.target, callRpc))
  const missing = REQUIRED_CAPABILITIES.filter((capability) => !capabilities.includes(capability))
  if (missing.length > 0) {
    return {
      state: 'unsupported',
      gaps: missing.map((capability) => ({
        code: 'capability_missing' as const,
        field: capability,
        message: capabilityMessage(capability)
      }))
    }
  }
  try {
    const options = await callRpc<PeerComposeOptionsResult>(
      args.target,
      'orchestration.peerComposeOptions',
      { schemaVersion: 1 }
    )
    return { state: 'loaded', options, gaps: options.gaps }
  } catch {
    return {
      state: 'unreachable',
      gaps: [
        {
          code: 'capability_missing',
          field: 'runtime',
          message:
            'The execution host did not answer the compose request. A host that cannot be reached is not a host with no drafts.'
        }
      ]
    }
  }
}

async function readCapabilities(
  target: RuntimeClientTarget,
  callRpc: PeerComposeCallRpc
): Promise<readonly string[]> {
  try {
    const status = await callRpc<{ capabilities?: string[] }>(
      target,
      'status.get',
      undefined,
      { timeoutMs: 15_000 }
    )
    return status.capabilities ?? []
  } catch {
    // An unreachable host is not a capable host. It is still reported as `unsupported` with the
    // capability named, because the user's next action (check the connection) differs from a draft
    // fix, and both are better than a raw method_not_found.
    return []
  }
}

function capabilityMessage(capability: string): string {
  if (capability === PEER_COMPOSE_RUNTIME_CAPABILITY) {
    return 'This execution host predates task-level Peer launch (`orchestration.peer-compose.v1`). Upgrade the host; this build does not fall back to a global launch profile for a new task.'
  }
  if (capability === CONTROLLER_LAUNCH_RUNTIME_CAPABILITY) {
    return 'This execution host has no controller launch role, so a Peer controller could not keep its Run authority after a restart.'
  }
  return `This execution host does not advertise ${capability}, which a Peer trial needs.`
}

export async function savePeerComposeDraft(args: {
  target: RuntimeClientTarget
  draftId: string | null
  expectedRevision: number | null
  draft: PeerComposeDraftBody
  callRpc?: PeerComposeCallRpc
}): Promise<PeerComposeDraftResult> {
  const callRpc = args.callRpc ?? defaultCallRpc
  return callRpc<PeerComposeDraftResult>(args.target, 'orchestration.peerDraftSave', {
    schemaVersion: 1,
    draftId: args.draftId,
    expectedRevision: args.expectedRevision,
    draft: args.draft
  })
}

/** Read-only on the host: no directory, terminal, Run or grant is created by a review. */
export async function reviewPeerComposeDraft(args: {
  target: RuntimeClientTarget
  draftId: string
  revision: number
  callRpc?: PeerComposeCallRpc
}): Promise<PeerComposeReviewResult> {
  const callRpc = args.callRpc ?? defaultCallRpc
  return callRpc<PeerComposeReviewResult>(args.target, 'orchestration.peerDraftReview', {
    schemaVersion: 1,
    draftId: args.draftId,
    revision: args.revision
  })
}

export async function confirmPeerCompose(args: {
  target: RuntimeClientTarget
  draftId: string
  revision: number
  reviewToken: string
  operationId: string
  callRpc?: PeerComposeCallRpc
}): Promise<PeerComposeConfirmResult> {
  const callRpc = args.callRpc ?? defaultCallRpc
  return callRpc<PeerComposeConfirmResult>(args.target, 'orchestration.peerComposeConfirm', {
    schemaVersion: 1,
    draftId: args.draftId,
    revision: args.revision,
    reviewToken: args.reviewToken,
    operationId: args.operationId
  })
}

export async function readPeerComposeOperation(args: {
  target: RuntimeClientTarget
  operationId: string
  callRpc?: PeerComposeCallRpc
}): Promise<PeerComposeConfirmResult> {
  const callRpc = args.callRpc ?? defaultCallRpc
  return callRpc<PeerComposeConfirmResult>(args.target, 'orchestration.peerComposeResult', {
    schemaVersion: 1,
    operationId: args.operationId
  })
}

/**
 * One stable operation id per **review**, not per draft revision.
 *
 * Why the review token and not just the revision: a confirmation that failed before any effect (an
 * expired review, a host that was temporarily unconfigured) must be retryable after a *new* review,
 * and the host distinguishes attempts by operation id. Deriving it from the review keeps the two
 * required properties at once — a double click on one review is the same operation, while a fresh
 * review is a fresh attempt on the same revision (which the host still collapses to one launch).
 *
 * It is not persisted: the host's revision-level check is what prevents a second population, so a
 * lost id loses nothing.
 */
export function peerComposeOperationId(
  draftId: string,
  revision: number,
  reviewToken: string
): string {
  return `peercompose_${draftId}_r${revision}_${tokenDigest(reviewToken)}`
}

function tokenDigest(reviewToken: string): string {
  // A short, non-reversible label; the token itself never goes into an id or a log line.
  let hash = 0
  for (let index = 0; index < reviewToken.length; index += 1) {
    hash = (hash * 31 + reviewToken.charCodeAt(index)) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export const PEER_COMPOSE_POLICY_ENV_NAME = PEER_COMPOSE_HOST_POLICY_ENV
