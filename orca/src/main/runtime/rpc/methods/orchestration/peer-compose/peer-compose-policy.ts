import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  PEER_COMPOSE_HOST_POLICY_ENV,
  PEER_COMPOSE_HOST_POLICY_VERSION,
  type PeerComposeGap,
  type PeerComposeHostPolicy
} from '../../../../../../shared/peer-compose'
import type { PeerTrialRef, PeerTrialSchedulerPolicy } from '../../../../../../shared/peer-trial'
import { PeerComposeHostPolicySchema } from '../../../../../../shared/peer-compose'
import { PEER_TRIAL_SCHEMA_VERSION } from '../../../../../../shared/peer-trial'
import { PeerSchedulerPolicyFileSchema } from '../peer/peer-policy'
import { peerRefusal } from '../peer/peer-refusal'

/**
 * The host's trusted compose policy (issue #168).
 *
 * Everything a task must not type per launch — approved repos, workspace roots, archive root,
 * pinned scheduler policies, reusable presets, approved grant records — lives in one document the
 * deployment owns. The desktop may read a summary of it; it may never write it, and the renderer
 * never supplies a path, a hash, a grant or a scaffold SHA for a *launch*.
 *
 * Why a file and not the settings blob: a paired runtime's settings live wherever the desktop runs,
 * while the archive root and scheduler command only mean something on the execution host. The path
 * comes from `PEER_COMPOSE_HOST_POLICY` so a deployment can place it without a code change, and a
 * missing/unreadable document is a named gap instead of a silently empty policy.
 */

export type PeerComposePolicyLoad =
  | {
      ok: true
      /** Where the document was read from; shown in the UI as the configuration source. */
      sourcePath: string
      /** sha256 of the file bytes: what the review pins, not the parsed object. */
      digest: string
      policy: PeerComposeHostPolicy
      scheduler: { policy: PeerTrialSchedulerPolicy; refs: PeerTrialRef[]; inputSchema: number }
    }
  | { ok: false; gaps: PeerComposeGap[]; sourcePath: string | null }

export type PeerComposePolicySeams = {
  env?: NodeJS.ProcessEnv
  readFile?: (path: string) => string
}

export function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * Resolve the policy document and the scheduler policy it pins.
 *
 * The scheduler half is read here rather than at confirm time so `peerComposeOptions` can state the
 * capability matrix up front: a host whose pinned scheduler still speaks `inputSchema: 1` cannot
 * hand the Runner a verifiable archive root, and the new entry refuses rather than launching with
 * the old argv and hoping the environment matches.
 */
export function loadPeerComposeHostPolicy(
  seams: PeerComposePolicySeams = {}
): PeerComposePolicyLoad {
  const env = seams.env ?? process.env
  const readFile = seams.readFile ?? ((path: string) => readFileSync(path, 'utf8'))
  const configured = env[PEER_COMPOSE_HOST_POLICY_ENV]
  if (!configured || configured.trim().length === 0) {
    return {
      ok: false,
      sourcePath: null,
      gaps: [
        {
          code: 'policy_unconfigured',
          field: PEER_COMPOSE_HOST_POLICY_ENV,
          message:
            `This execution host has no Peer compose policy. Deployment configures one file and ` +
            `points ${PEER_COMPOSE_HOST_POLICY_ENV} at it; a task cannot supply it.`
        }
      ]
    }
  }
  const sourcePath = configured.trim()
  let content: string
  try {
    content = readFile(sourcePath)
  } catch {
    return {
      ok: false,
      sourcePath,
      gaps: [
        {
          code: 'policy_unconfigured',
          field: PEER_COMPOSE_HOST_POLICY_ENV,
          message: `The configured policy file ${sourcePath} cannot be read on this host.`,
          detail: { path: sourcePath }
        }
      ]
    }
  }
  const parsed = parseJson(content)
  if (parsed === undefined) {
    return {
      ok: false,
      sourcePath,
      gaps: [
        {
          code: 'policy_invalid',
          field: 'policy',
          message: `The policy file ${sourcePath} is not JSON, so this host has no usable policy.`,
          detail: { path: sourcePath }
        }
      ]
    }
  }
  const validated = PeerComposeHostPolicySchema.safeParse(parsed)
  if (!validated.success) {
    return {
      ok: false,
      sourcePath,
      gaps: validated.error.issues.slice(0, 24).map((issue) => ({
        code: 'policy_invalid' as const,
        field: issue.path.join('.') || 'policy',
        message: issue.message
      }))
    }
  }
  const policy = validated.data
  const scheduler = resolveSchedulerPolicy(policy.schedulerPolicies, readFile)
  if (!scheduler.ok) {
    return { ok: false, sourcePath, gaps: scheduler.gaps }
  }
  return {
    ok: true,
    sourcePath,
    digest: sha256Text(content),
    policy,
    scheduler: scheduler.scheduler
  }
}

function resolveSchedulerPolicy(
  refs: PeerTrialRef[],
  readFile: (path: string) => string
):
  | {
      ok: true
      scheduler: { policy: PeerTrialSchedulerPolicy; refs: PeerTrialRef[]; inputSchema: number }
    }
  | { ok: false; gaps: PeerComposeGap[] } {
  const documents: { policy: PeerTrialSchedulerPolicy; ref: PeerTrialRef }[] = []
  for (const ref of refs) {
    let content: string
    try {
      content = readFile(ref.path)
    } catch {
      return {
        ok: false,
        gaps: [
          {
            code: 'policy_invalid',
            field: 'schedulerPolicies',
            message: `The pinned scheduler policy ${ref.path} cannot be read on this host.`,
            detail: { path: ref.path }
          }
        ]
      }
    }
    const actual = sha256Text(content)
    if (actual !== ref.sha256) {
      return {
        ok: false,
        gaps: [
          {
            code: 'policy_invalid',
            field: 'schedulerPolicies',
            message:
              `The pinned scheduler policy ${ref.path} changed after it was approved; a launch ` +
              'cannot use a document the host did not pin.',
            detail: { path: ref.path, expected: ref.sha256, actual }
          }
        ]
      }
    }
    const parsed = parseJson(content)
    if (parsed === undefined || typeof parsed !== 'object' || parsed === null) {
      return {
        ok: false,
        gaps: [
          {
            code: 'policy_invalid',
            field: 'schedulerPolicies',
            message: `The pinned scheduler policy ${ref.path} is not a JSON object.`,
            detail: { path: ref.path }
          }
        ]
      }
    }
    const record = parsed as Record<string, unknown>
    if (!('peerTrialScheduler' in record)) {
      continue
    }
    const document = PeerSchedulerPolicyFileSchema.safeParse(record)
    if (!document.success) {
      return {
        ok: false,
        gaps: document.error.issues.slice(0, 12).map((issue) => ({
          code: 'policy_invalid' as const,
          field: `schedulerPolicies.${issue.path.join('.')}`,
          message: issue.message
        }))
      }
    }
    documents.push({
      policy: {
        schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
        peerTrialScheduler: document.data.peerTrialScheduler,
        controlPlane: document.data.controlPlane
      },
      ref
    })
  }
  if (documents.length === 0) {
    return {
      ok: false,
      gaps: [
        {
          code: 'policy_invalid',
          field: 'schedulerPolicies',
          message:
            'No pinned scheduler policy declares `peerTrialScheduler`, so this host has no ' +
            'supervised scheduler entry; compose refuses rather than launching unsupervised.'
        }
      ]
    }
  }
  if (documents.length > 1) {
    return {
      ok: false,
      gaps: [
        {
          code: 'policy_invalid',
          field: 'schedulerPolicies',
          message:
            'More than one pinned scheduler policy declares `peerTrialScheduler`; one launch has ' +
            'one execution host.',
          detail: { documents: documents.length }
        }
      ]
    }
  }
  const only = documents[0]!
  return {
    ok: true,
    scheduler: {
      policy: only.policy,
      refs,
      inputSchema: only.policy.peerTrialScheduler.inputSchema ?? 1
    }
  }
}

function parseJson(content: string): unknown {
  try {
    return JSON.parse(content) as unknown
  } catch {
    return undefined
  }
}

/** The gap a host without the versioned handoff reports; compose never degrades to schema 1. */
export function schedulerHandoffGap(inputSchema: number): PeerComposeGap | null {
  if (inputSchema === 2) {
    return null
  }
  return {
    code: 'scheduler_handoff_unsupported',
    field: 'schedulerPolicies',
    message:
      'This host pins a scheduler policy with inputSchema 1, which cannot receive the approved ' +
      'archive root. The task-level launch needs a scheduler that speaks inputSchema 2, and will ' +
      'not fall back to an environment variable that could name a different directory.',
    detail: { inputSchema, required: 2 }
  }
}

/** A refusal for malformed compose params, so a handler never returns half a result. */
export function peerComposeRefusal(code: string, message: string, data: Record<string, unknown> = {}): never {
  peerRefusal(code, message, data)
}

export const PEER_COMPOSE_POLICY_VERSION = PEER_COMPOSE_HOST_POLICY_VERSION
