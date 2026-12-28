import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import type { PeerTrialRef, PeerTrialSchedulerPolicy } from '../../../../../../shared/peer-trial'
import { parsePeerBody, peerRefusal } from './peer-refusal'

/**
 * The host side of M0 §8.2: the caller pins authorization files by content, and the execution host
 * is the only party that turns one of them into a scheduler command line. Nothing here is taken
 * from the request except the paths and their hashes, so a renderer cannot name a program to run.
 */
const AbsolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => isAbsolute(value), 'expected an absolute path on the execution host')

export const PeerSchedulerPolicyFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    peerTrialScheduler: z
      .object({
        command: AbsolutePath,
        args: z.array(z.string().max(4096)).max(64),
        env: z.record(z.string(), z.string()).optional(),
        /**
         * Which handoff the scheduler understands (issue #168). `1` (or absent) is the frozen argv
         * of `orchestration.peer.v1`: no archive root travels beside the plan. `2` is the versioned
         * handoff: the bridge appends `--archive-root` and writes `launch-manifest.v2.json`, and the
         * Runner refuses unless both agree. The new compose entry requires `2`; it never treats `1`
         * as a safe fallback, because then the approved archive root could be replaced by the
         * deployment's environment.
         */
        inputSchema: z.union([z.literal(1), z.literal(2)]).optional()
      })
      .strict(),
    // The scheduler reads its bearer from this file itself; the path is not a secret, and the
    // token never travels through the bridge, the request or a response.
    controlPlane: z.union([
      z.object({ url: z.url(), bearerFile: AbsolutePath }).strict(),
      z.object({ transport: z.literal('orca-cli') }).strict()
    ]),
    /**
     * M3-ext (#612): the integrator's Forgejo write token is a bearer *file* the scheduler
     * reads itself — the path is not a secret and the token never enters `env`, argv values
     * other than the path, or a response. Only the path travels.
     */
    integrator: z
      .object({ forgejo: z.object({ bearerFile: AbsolutePath }).strict() })
      .strict()
      .optional()
  })
  .strict()

/**
 * A credential-shaped environment name is refused rather than forwarded: the scheduler's authority
 * is the control-plane bearer file, and copying a provider key into it would create the second,
 * unaccounted credential path M0 §8.2 exists to prevent.
 */
const CREDENTIAL_NAME = /(token|secret|key|password|passwd|bearer|credential|auth)/i

export type PeerPolicySeams = { readFile: (path: string) => string }

const defaultSeams: PeerPolicySeams = {
  readFile: (path) => readFileSync(path, 'utf8')
}

export type ResolvedPeerPolicy = {
  policy: PeerTrialSchedulerPolicy
  refs: PeerTrialRef[]
}

/**
 * Read every pinned file and require its current content to still hash to the pinned value.
 *
 * Exactly one referenced document may declare `peerTrialScheduler`: two would be two execution
 * hosts' worth of policy for one launch, and none means the caller pinned files that cannot start
 * the supervised entry at all.
 */
export function resolvePeerSchedulerPolicy(
  refs: readonly PeerTrialRef[],
  seams: Partial<PeerPolicySeams> = defaultSeams
): ResolvedPeerPolicy {
  const readFile = seams.readFile ?? defaultSeams.readFile
  const documents: PeerTrialSchedulerPolicy[] = []
  for (const ref of refs) {
    if (!isAbsolute(ref.path)) {
      peerRefusal(CODES.planInvalid, 'authorization.refs must carry absolute paths.', {
        field: 'authorization.refs',
        path: ref.path
      })
    }
    let content: string
    try {
      content = readFile(ref.path)
    } catch {
      peerRefusal(
        CODES.planInvalid,
        `authorization.refs pins ${ref.path}, which this host cannot read.`,
        { field: 'authorization.refs', path: ref.path, reason: 'unreadable' }
      )
    }
    const actual = createHash('sha256').update(content, 'utf8').digest('hex')
    if (actual !== ref.sha256) {
      peerRefusal(
        CODES.planInvalid,
        `authorization.refs pins ${ref.path} at a different content: the file changed after it was ` +
          'pinned, so it is not the policy that was approved.',
        { field: 'authorization.refs', path: ref.path, expected: ref.sha256, actual }
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(content) as unknown
    } catch {
      peerRefusal(
        CODES.planInvalid,
        `authorization.refs pins ${ref.path}, which is not JSON; a policy file the host cannot read ` +
          'is not a policy it can follow.',
        { field: 'authorization.refs', path: ref.path, reason: 'not_json' }
      )
    }
    if (!looksLikeSchedulerPolicy(parsed)) {
      continue
    }
    documents.push(
      parsePeerBody(
        PeerSchedulerPolicyFileSchema,
        parsed,
        CODES.capabilityMissing,
        `The peerTrialScheduler policy in ${ref.path}`
      )
    )
  }
  if (documents.length === 0) {
    peerRefusal(
      CODES.capabilityMissing,
      'No pinned authorization file declares a peerTrialScheduler, so this host has no supervised ' +
        'scheduler entry to start. Refusing rather than running an unsupervised trial.',
      { reason: 'peer_scheduler_policy_missing' }
    )
  }
  if (documents.length > 1) {
    peerRefusal(
      CODES.capabilityMissing,
      'More than one pinned authorization file declares a peerTrialScheduler; one launch has one ' +
        'execution host.',
      { reason: 'peer_scheduler_policy_ambiguous', documents: documents.length }
    )
  }
  const policy = documents[0]!
  const env = policy.peerTrialScheduler.env ?? {}
  const credentials = Object.keys(env).filter((name) => CREDENTIAL_NAME.test(name))
  if (credentials.length > 0) {
    peerRefusal(
      CODES.capabilityMissing,
      'The scheduler policy declares credential-shaped environment names. The scheduler reads its ' +
        'authority from the control-plane bearer file; provider keys are not copied into it.',
      { reason: 'peer_scheduler_env_carries_credential', names: credentials.sort() }
    )
  }
  return { policy, refs: refs.map((ref) => ({ path: ref.path, sha256: ref.sha256 })) }
}

function looksLikeSchedulerPolicy(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'peerTrialScheduler' in value
  )
}
