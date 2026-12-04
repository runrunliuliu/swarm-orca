import type { CommandSpec } from '../args'
import { GLOBAL_FLAGS } from '../args'

/**
 * The `orchestration.peer.v1` CLI surface (M0 §8.1).
 *
 * The launch takes one request file rather than a flag per plan field: the plan is a closed,
 * hashed document, and rebuilding it flag by flag is how a caller ends up hashing something other
 * than what it sent. The file carries no credential — the bridge derives the scheduler's authority
 * on the execution host from the pinned authorization refs.
 */
export const ORCHESTRATION_PEER_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['orchestration', 'peer-launch'],
    summary: 'Start one supervised Peer trial from a fixed plan (orchestration.peer.v1)',
    usage: 'orca orchestration peer-launch --request <file> [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'request'],
    notes: [
      'Capability orchestration.peer.v1. An older host refuses the unknown method; update Orca on the execution host instead of retrying another verb.',
      'The request file is JSON: schemaVersion, plan, planSha256, workingDir, archiveDir, authorization.refs and idempotencyKey. It carries no token, model key, provider path or terminal handle, and the bridge has no field for one.',
      'Replaying the same idempotencyKey with the same plan returns the same launch with effectsApplied false. The same key with another plan is peer_plan_hash_mismatch; an active launch of the same plan is peer_launch_exists.',
      'The execution host resolves the pinned authorization refs and starts the supervised scheduler; the trial state is read later with peer-status, never inferred from this reply.'
    ]
  },
  {
    path: ['orchestration', 'peer-list'],
    summary: 'List the Peer launch records this host kept (read-only)',
    usage: 'orca orchestration peer-list [--limit <n>] [--cursor <cursor>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'limit', 'cursor'],
    notes: [
      'Capability orchestration.peer.v1. Read-only: it starts, stops and rewrites nothing.',
      'A host that advertises peer.v1 but predates this verb answers method_not_found; the Runs view then keeps this device\u2019s receipts and says the host list could not be read. Nothing is inferred from that failure.',
      'Newest first, bounded page. Continue with --cursor; an absent --limit is a small default page, never an unbounded read.',
      'A row is the host launch record: launchId, trialId, launch state and the frozen plan counts. It carries no credential and no host path, so it is safe to read from another client.',
      'The launch state is not the trial state. Read live facts with peer-status; a listed launch with no journal is still unknown.'
    ]
  },
  {
    path: ['orchestration', 'peer-status'],
    summary: 'Read one Peer trial launch projection (read-only)',
    usage: 'orca orchestration peer-status --launch <launch_id> [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'launch'],
    notes: [
      'Capability orchestration.peer.v1. Read-only: it starts, stops and rewrites nothing.',
      'Every projected field carries its source and observedAt. The trial state comes from the Runner journal; when that journal is absent the state is unknown with a gap, never 0 and never "finished".',
      'A scheduler that exited is reported as exited, which is not the same as a trial that stopped. A delivered stop request without journal evidence reports quiescence_unproven.'
    ]
  },
  {
    path: ['orchestration', 'peer-stop'],
    summary: 'Request the supervised scheduler of one Peer trial to stop',
    usage:
      'orca orchestration peer-stop --launch <launch_id> --reason <text> --idempotency-key <key> [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'launch', 'reason', 'idempotency-key'],
    notes: [
      'Capability orchestration.peer.v1. stop_requested is acceptance, not quiescence: confirm the trial actually stopped with peer-status.',
      'The signal reaches only the process group this host recorded at launch and can still re-identify. A pid it cannot prove is peer_stop_unavailable, and nothing is recorded as stopped.',
      'Idempotent by --idempotency-key: a replay returns the first accepted request and its original acceptedAt.'
    ]
  }
]
