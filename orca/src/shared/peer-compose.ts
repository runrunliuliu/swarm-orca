import { z } from 'zod'
import { PEER_TRIAL_SCHEMA_VERSION } from './peer-trial'
import { PeerTrialRuntimeSchema } from './peer-trial-runtime-schema'
import { PeerTrialRefSchema } from './rpc-contract/orchestration-peer-params'

/**
 * `orchestration.peer-compose.v1` (issue #168): task-scoped Peer launch on the execution host.
 *
 * The old entry point (`orchestration.peer.v1`) takes one complete launch document from Settings,
 * which forces every task to share one global JSON blob. This contract splits that document into
 * the four things it mixed together:
 *
 * - **host policy** (`peer-compose-host-v1`, this file): repos, workspace roots, archive root,
 *   scheduler policy pins, reusable presets and the approved grant records a launch may use. Host
 *   trusted, deployment provided, read-only in the UI.
 * - **draft** (`PeerComposeDraftBody`): one task's intent — repo, base ref, prompt, population
 *   shape, budget/limit requests — persisted on the execution host with a revision for CAS.
 * - **review**: a read-only resolution of that draft against the policy, returning either the gaps
 *   a human must fix or a short-lived token bound to exactly what was reviewed.
 * - **snapshot**: frozen at confirm, before any directory, terminal or Run exists.
 *
 * Frozen `peer-trial-v1` semantics are untouched: confirm composes the same plan the old bridge
 * already accepts and calls it. Nothing here mints a grant, invents a budget or guesses a SHA.
 */

/** Advertised only when all five methods below are registered on the host. */
export const PEER_COMPOSE_RUNTIME_CAPABILITY = 'orchestration.peer-compose.v1'

/** The policy document version. An unknown value is refused, never partially understood. */
export const PEER_COMPOSE_HOST_POLICY_VERSION = 1

/** A review token outlives a human's pause, not an afternoon: five minutes, never extended. */
export const PEER_COMPOSE_REVIEW_TTL_MS = 5 * 60_000

/** Draft and snapshot bodies are bounded so a paste cannot become a multi-megabyte row. */
export const PEER_COMPOSE_MAX_PROMPT_BYTES = 65_536
export const PEER_COMPOSE_MAX_PRESETS = 32
export const PEER_COMPOSE_MAX_REPOS = 64
export const PEER_COMPOSE_MAX_GRANTS = 64

export const PEER_COMPOSE_GAP_CODES = [
  'policy_unconfigured',
  'policy_invalid',
  'capability_missing',
  'repo_not_allowed',
  /**
   * The policy approves this repo but names no path for it, and the execution host's own repo
   * registry has no such repo (or cannot be read). Nothing is guessed: a compose review cannot
   * invent a checkout path. The repair is on the host (register the repo) or in the policy (name
   * the two paths explicitly).
   */
  'repo_registry_unavailable',
  'baseline_unresolvable',
  'scaffold_missing',
  'workspace_root_outside_policy',
  'archive_unconfigured',
  'archive_not_persistent',
  'archive_overlaps_working_dir',
  'scheduler_handoff_unsupported',
  'grant_missing',
  'grant_record_invalid',
  'grant_objective_mismatch',
  'grant_expired',
  'grant_revoked',
  'grant_already_bound',
  'grant_worker_limit',
  'grant_repo_scope_mismatch',
  'preset_unknown',
  'preset_over_budget',
  'preset_over_duration',
  'peers_out_of_range',
  'deadline_invalid',
  'draft_not_found',
  'draft_revision_conflict',
  'review_token_invalid',
  'review_token_expired',
  'review_stale',
  'operation_conflict',
  /**
   * A confirmation refused after the bridge had already recorded a launch. The gap says a trial may
   * exist so the caller checks the recorded row instead of concluding nothing started.
   */
  'launch_recorded',
  /**
   * An earlier attempt may have launched something, but the host has no row to prove it. It is a
   * gap rather than "nothing started": the difference is exactly what the caller must not guess.
   */
  'launch_state_unknown',
  'compose_failed'
] as const

export type PeerComposeGapCode = (typeof PEER_COMPOSE_GAP_CODES)[number]

/** A gap names a field a human can act on; it is a request for input, not an execution result. */
export type PeerComposeGap = {
  code: PeerComposeGapCode
  message: string
  field?: string
  detail?: Record<string, unknown>
}

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'expected a lowercase sha256 hex digest')
const GitSha = z.string().regex(/^[0-9a-f]{40}$/, 'expected a full 40-character git commit sha')
/** Renderer-safe: shared code runs in the browser bundle, so no `node:path` here. */
function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)
}

const AbsolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => isAbsolutePath(value), 'expected an absolute path on the execution host')
const SafeId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, 'expected a path-safe identifier')

/**
 * A reusable preference. It may narrow what the host allows; it can never widen it, and it never
 * carries a task prompt, a baseline SHA, a grant or an absolute deadline (that is the bug #168
 * exists to remove — task data living in a global preset).
 *
 * `runtime` is the frozen plan's Worker launch pin (#169): a preset is copied into the plan's
 * `runtime` verbatim, so it cannot keep the replaced `profile` field and then be refused at launch.
 */
export const PeerComposePresetSchema = z
  .object({
    presetId: SafeId,
    label: z.string().min(1).max(120),
    runtime: PeerTrialRuntimeSchema,
    peers: z.object({ max: z.number().int().min(1).max(32), suggested: z.number().int().min(1).max(32) }).strict(),
    boardSuggested: z.boolean(),
    durationMinutes: z
      .object({ suggested: z.number().int().min(1).max(10_080), max: z.number().int().min(1).max(10_080) })
      .strict(),
    limits: z
      .object({
        controllerLimit: z.number().int().min(1).max(64),
        launchSkewMs: z.number().int().min(0).max(86_400_000),
        startupTimeoutMs: z.number().int().min(1_000).max(3_600_000),
        stopGraceMs: z.number().int().min(0).max(600_000),
        evaluatorDrainMs: z.number().int().min(0).max(600_000)
      })
      .strict(),
    budget: z
      .object({
        maxSubmissions: z.number().int().min(1).max(100_000),
        maxCostUnits: z.number().int().min(0).max(1_000_000_000).nullable()
      })
      .strict(),
    evaluator: z
      .object({
        adapter: z.string().min(1).max(64),
        version: z.number().int().min(1).max(1000),
        configSha256: Sha256Hex
      })
      .strict()
      .nullable(),
    selection: z
      .object({
        direction: z.enum(['minimize', 'maximize']),
        tieBreak: z.tuple([z.literal('earliestAccepted'), z.literal('candidateSha256')])
      })
      .strict()
  })
  .strict()
  .refine((preset) => preset.peers.suggested <= preset.peers.max, {
    path: ['peers', 'suggested'],
    message: 'suggested must not exceed max'
  })
  .refine((preset) => preset.durationMinutes.suggested <= preset.durationMinutes.max, {
    path: ['durationMinutes', 'suggested'],
    message: 'suggested must not exceed max'
  })

/**
 * One approved repo. `workspaceRoot` is the host's allocation root for that repo's worktrees (the
 * value `computeWorkspaceRoot` produces there); the Peer management directory is always placed under
 * it, so no per-task absolute path is typed by a human.
 *
 * `repoPath` and `workspaceRoot` are **optional** (issue #188). `repoId` already names a repo the
 * host registry holds, and the registry knows both paths: restating them in the policy was a hand
 * copy that could only drift, and `workspaceRoot` was by definition the value
 * `computeWorkspaceRoot(repoPath, workspaceDir)` produces on that host. A review derives what the
 * document omits from the host registry and records which of the two it used (see
 * `PeerComposeResolution.repo.repoPathSource`).
 *
 * What is *not* derived:
 *
 * - `scaffoldSha` stays required (nullable): it is an approval, and the code refuses to assume
 *   `scaffoldSha = baseSha`.
 * - Presence in `repos[]` is still the whitelist. A repo the document does not list is refused even
 *   when the host has it registered, because the grant's repo scope is a second gate, not a
 *   substitute for host approval.
 *
 * Omitting both is legal only where the registry can answer. When it cannot, the review reports
 * `repo_registry_unavailable` instead of reading an empty string as a path.
 */
export const PeerComposeRepoPolicySchema = z
  .object({
    repoId: z.string().min(1).max(128),
    repoPath: AbsolutePath.optional(),
    workspaceRoot: AbsolutePath.optional(),
    /** `null` means the host has no approved scaffold strategy: compose refuses rather than guess. */
    scaffoldSha: GitSha.nullable()
  })
  .strict()

/**
 * What the execution host's own repo registry says about one approved repo (issue #188).
 *
 * It is the seam a compose review derives omitted paths from; the shape is deliberately plain (no
 * `Repo`, no settings) so the resolver depends on the three facts it needs and nothing else.
 * `source` travels into the snapshot, so a reader of the frozen record can tell a path the policy
 * approved from one the host derived at review time.
 */
export type PeerComposeHostRepoFacts = {
  repoId: string
  repoPath: string
  workspaceRoot: string
  source: 'host_registry'
}

/**
 * Where a resolved path came from. `policy` is a value a human approved in the deployment document;
 * `host_registry` is a value this host derived at review time from its registered repo plus its own
 * worktree placement rules. The snapshot keeps the resolved value *and* this tag, because "approved"
 * and "derived" are different evidence even when the string is identical.
 */
export type PeerComposePathSource = 'policy' | 'host_registry'

/** A grant record pinned by content. Compose matches it; it never mints or edits one. */
export const PeerComposeApprovedGrantSchema = z
  .object({ grantId: z.uuid(), record: PeerTrialRefSchema })
  .strict()

export const PeerComposeHostPolicySchema = z
  .object({
    schemaVersion: z.literal(PEER_COMPOSE_HOST_POLICY_VERSION),
    policyId: z.string().min(1).max(120),
    /** Persistent archive root; deployment configures it once and every trial leaf lives under it. */
    archiveRoot: AbsolutePath,
    /** Pinned scheduler policies the bridge may start. Compose requires `inputSchema: 2`. */
    schedulerPolicies: z.array(PeerTrialRefSchema).min(1).max(16),
    repos: z.array(PeerComposeRepoPolicySchema).min(1).max(PEER_COMPOSE_MAX_REPOS),
    presets: z.array(PeerComposePresetSchema).max(PEER_COMPOSE_MAX_PRESETS),
    approvedGrants: z.array(PeerComposeApprovedGrantSchema).max(PEER_COMPOSE_MAX_GRANTS)
  })
  .strict()

export type PeerComposePreset = z.infer<typeof PeerComposePresetSchema>
export type PeerComposeRepoPolicy = z.infer<typeof PeerComposeRepoPolicySchema>
export type PeerComposeHostPolicy = z.infer<typeof PeerComposeHostPolicySchema>

/**
 * One task's intent, as the create screen submits it. No path, no hash, no grant reference and no
 * scaffold SHA: those are host facts derived at review time.
 */
export const PeerComposeDraftBodySchema = z
  .object({
    presetId: SafeId,
    repoId: z.string().min(1).max(128),
    /** The ref a human picked; the backend resolves and freezes the full commit SHA. */
    baseRef: z.string().min(1).max(256),
    prompt: z.string().min(1).max(PEER_COMPOSE_MAX_PROMPT_BYTES),
    boardEnabled: z.boolean(),
    peers: z.number().int().min(1).max(32),
    maxWorkers: z.number().int().min(1).max(64),
    durationMinutes: z.number().int().min(1).max(10_080),
    /** Absolute instant with an explicit offset; never a relative "in two hours". */
    deadlineAt: z.iso.datetime({ offset: true }),
    budgetMaxSubmissions: z.number().int().min(1).max(100_000),
    /** Stable reference only. A draft is a launch draft, not a new product-wide Task. */
    taskRecordId: z.string().min(1).max(128).nullable()
  })
  .strict()

export type PeerComposeDraftBody = z.infer<typeof PeerComposeDraftBodySchema>

export type PeerComposeDraft = {
  draftId: string
  repoId: string
  revision: number
  body: PeerComposeDraftBody
  taskSha256: string
  createdAt: string
  updatedAt: string
}

/** What the review resolved. Everything a human must see before confirming is here. */
export type PeerComposeResolution = {
  draftId: string
  revision: number
  taskSha256: string
  preset: { presetId: string; label: string }
  /**
   * `repoPath` is always the value the launch will use, never a half-answer; `repoPathSource` says
   * whether the policy document supplied it or the host registry did.
   *
   * Adding a field here changes `reviewDigestOf` (it hashes this whole object), and therefore which
   * `snapshotSha256` a review token names. That is intended and safe: the token is short-lived host
   * state written by the same build that reads it, and a token minted by an older build simply no
   * longer matches — the confirm reports `review_stale` and the human reviews again. The frozen plan
   * and `planSha256` are untouched: this type is not part of the plan.
   */
  repo: {
    repoId: string
    repoPath: string
    repoPathSource: PeerComposePathSource
    baseRef: string
    baseSha: string
  }
  scaffold: { sha: string; source: 'host_policy' }
  population: {
    peers: number
    boardEnabled: boolean
    maxWorkers: number
    durationMinutes: number
    /** One team Run when Board is ON; one Run per peer when it is OFF. */
    runs: number
    controllers: number
  }
  budget: { maxSubmissions: number; maxCostUnits: number | null }
  deadlineAt: string
  grants: { grantId: string; recordPath: string; recordSha256: string; scope: 'team' | 'peer' }[]
  directories: {
    /** `<workspaceRoot>/.orca/peer/<draftKey>/<trialKey>` on the execution host. */
    trialDir: string
    workspaceRoot: string
    /** Whether the policy named this root or the host derived it from its own placement rules. */
    workspaceRootSource: PeerComposePathSource
    archiveRoot: string
    /** `null` when no leaf can be predicted honestly: the Runner registers the real one. */
    archiveLeafPattern: string
  }
  scheduler: { policyRefs: { path: string; sha256: string }[]; inputSchema: 2 }
  policy: { policyId: string }
  notes: string[]
}

export type PeerComposeReviewResult =
  | {
      schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
      outcome: 'reviewed'
      review: PeerComposeResolution
      /** Short-lived, bound to the resolution digest. It is not an authorization. */
      reviewToken: string
      reviewTokenSha256: string
      expiresAt: string
    }
  | {
      schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
      outcome: 'blocked'
      draftId: string
      revision: number
      gaps: PeerComposeGap[]
      /** What a human can copy to request approval; never an approval itself. */
      requestSummary: string
    }

export type PeerComposeOptionsResult = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  /** `null` when this host has no readable policy file; `gaps` then says why. */
  policy: {
    policyId: string
    archiveRoot: string
    schedulerInputSchema: number | null
    /**
     * `null` paths are not a gap by themselves: they mean this entry omits a value the host derives
     * at review time (`repoPathSource` / `directories.workspaceRootSource` then say so). Only a
     * review can tell whether the registry actually has it, so the options answer does not guess.
     */
    repos: {
      repoId: string
      repoPath: string | null
      workspaceRoot: string | null
      scaffoldConfigured: boolean
    }[]
    presets: PeerComposePreset[]
    approvedGrants: { grantId: string }[]
  } | null
  /** Capability matrix the new entry requires; a missing one blocks compose, never degrades it. */
  capabilities: { peerCompose: boolean; controllerLaunch: boolean; schedulerHandoff: boolean }
  gaps: PeerComposeGap[]
}

/** A saved draft as the composer lists it: enough to pick one, never the whole document. */
export type PeerComposeDraftSummary = {
  draftId: string
  revision: number
  repoId: string
  presetId: string
  /** A short, non-secret excerpt so a human can recognise the task; no hash here. */
  promptExcerpt: string
  taskSha256: string
  updatedAt: string
}

export type PeerComposeDraftListResult = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  drafts: PeerComposeDraftSummary[]
}

export type PeerComposeDraftReadResult = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  draft: PeerComposeDraft
}

export type PeerComposeDraftResult = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  draft: PeerComposeDraft
  /** False when saving created the draft; true when an existing row was replaced. */
  replaced: boolean
}

export type PeerComposeOperationState = 'pending' | 'completed' | 'failed'

/**
 * What a confirmation actually proved about side effects. A refusal is not proof that nothing
 * exists — the bridge records a launch before it spawns — so "nothing started" is only ever said
 * when the host's own launch table has no row for this plan.
 */
export type PeerComposeVerification =
  | 'no_launch_recorded'
  | 'launch_recorded'
  | 'not_checked'

export type PeerComposeLaunchReceipt = {
  trialId: string
  peers: number
  runs: number
  worktrees: number
  workerLimit: number
  boardEnabled: boolean
  evaluator: string | null
  acceptedAt: string
  presetId: string
}

export type PeerComposeConfirmResult = {
  schemaVersion: typeof PEER_TRIAL_SCHEMA_VERSION
  operationId: string
  state: PeerComposeOperationState
  /** Present once the bridge accepted the launch; read live facts through `peerStatus`. */
  launch: {
    launchId: string
    planSha256: string
    trialDir: string
    archiveRoot: string
    receipt: PeerComposeLaunchReceipt | null
  } | null
  snapshotSha256: string | null
  gaps: PeerComposeGap[]
  message: string
  verification: PeerComposeVerification
}

/** The environment variable a deployment uses to point the host at its policy document. */
export const PEER_COMPOSE_HOST_POLICY_ENV = 'PEER_COMPOSE_HOST_POLICY'
