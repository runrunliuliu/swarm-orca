import { isAbsolute, join, resolve, sep } from 'node:path'
import type {
  PeerComposeDraftBody,
  PeerComposeGap,
  PeerComposeHostPolicy,
  PeerComposeHostRepoFacts,
  PeerComposePathSource,
  PeerComposePreset,
  PeerComposeResolution,
  PeerComposeScaffold
} from '../../../../../../shared/peer-compose'
import { peerComposeRepoScaffolds } from '../../../../../../shared/peer-compose'
import type { PeerTrialPlan, PeerTrialPlanMember, PeerTrialRef } from '../../../../../../shared/peer-trial'
import { PEER_TRIAL_SCHEMA_VERSION } from '../../../../../../shared/peer-trial'
import { peerTrialIdempotencyKey } from '../../../../../../shared/peer-trial-compose'
import { peerTrialPlanSha256ForClient } from '../../../../../../shared/peer-trial-canonical'
import { peerTrialPromptSha256 } from '../../../../../../shared/peer-trial-plan-hash'
import { startGrantSubmittedSchema } from '../../../../orchestration/start-grant-policy'
import { hashCanonical } from '../../../orchestration-mutation-receipt'
import { schedulerHandoffGap, sha256Text } from './peer-compose-policy'

/**
 * Resolve one draft against the host policy (issue #168): this is the read-only half of the new
 * entry. It touches no directory, no terminal and no Run.
 *
 * The order matters only for what a human reads first; every gap is collected instead of stopping
 * at the first one, because "missing grant" and "scaffold not approved" are different actions.
 * Nothing here invents a value: an unapproved scaffold, an unmatched grant or an unknown scheduler
 * handoff is a gap, never a default.
 */

export type PeerComposeFsFacts = {
  realpath: (path: string) => string
  exists: (path: string) => boolean
  isDirectory: (path: string) => boolean
  isWritable: (path: string) => boolean
}

/** What the database knows about one candidate grant, read through `start-grant-policy`. */
export type PeerComposeGrantState = {
  exists: boolean
  revoked: boolean
  boundRunId: string | null
  expiresAt: string | null
  maxWorkers: number | null
  /** `repoId -> worktreeIds | null`; `null` means every worktree of that repo. */
  repoScopes: Record<string, string[] | null>
}

export type PeerComposeResolveDeps = {
  now: () => number
  readFile: (path: string) => string
  fs: PeerComposeFsFacts
  /** `rev-parse --verify <ref>^{commit}` on the execution host; `null` when it does not resolve. */
  resolveBaseSha: (repoPath: string, ref: string) => Promise<string | null>
  /**
   * Whether `sha` is a commit reachable from this checkout (issue #190). A registered scaffold whose
   * object does not exist, or exists only as a dangling object, cannot start a trial; the review
   * reports `scaffold_unreachable` instead of letting provision fail as `peer_provision_failed`.
   */
  scaffoldReachable: (repoPath: string, sha: string) => Promise<boolean>
  grantState: (grantId: string) => PeerComposeGrantState
  /**
   * This host's registered repo and the workspace root its worktrees are allocated under (issue
   * #188): the value `computeWorkspaceRoot` produces here. `null` when the host has no such repo —
   * never a guessed path, and never an empty string read as one.
   *
   * Async because the host resolves the root through the same placement rules worktree creation
   * uses, and that probe is allowed to await (it may need a WSL distro's home).
   */
  hostRepoFacts: (repoId: string) => Promise<PeerComposeHostRepoFacts | null>
}

export type PeerComposePrepared = {
  resolution: PeerComposeResolution
  plan: PeerTrialPlan
  planSha256: string
  idempotencyKey: string
  workingDir: string
  archiveRoot: string
  schedulerRefs: PeerTrialRef[]
  /** Matched grant deadlines: a review token may not outlive one of them. */
  grantExpiries: string[]
  /** sha256 over (resolution, plan hash, policy digest): what a review token names. */
  reviewDigest: string
}

export type PeerComposePrepareResult =
  | { ok: true; prepared: PeerComposePrepared }
  | { ok: false; gaps: PeerComposeGap[]; requestSummary: string }

type SchedulerInput = {
  refs: PeerTrialRef[]
  inputSchema: number
  policy: { peerTrialScheduler: { inputSchema?: 1 | 2 } }
}

const MAX_GAPS = 24

export async function preparePeerCompose(args: {
  draft: { draftId: string; revision: number }
  body: PeerComposeDraftBody
  taskSha256: string
  policy: PeerComposeHostPolicy
  policyDigest: string
  scheduler: SchedulerInput
  deps: PeerComposeResolveDeps
}): Promise<PeerComposePrepareResult> {
  const { body, policy, taskSha256, deps } = args
  const gaps: PeerComposeGap[] = []
  const add = (gap: PeerComposeGap): void => {
    if (gaps.length < MAX_GAPS) {
      gaps.push(gap)
    }
  }
  const nowMs = deps.now()
  const preset = policy.presets.find((entry) => entry.presetId === body.presetId)
  if (!preset) {
    add({
      code: 'preset_unknown',
      field: 'presetId',
      message: `The host policy has no preset "${body.presetId}"; a task may only use a preset the host offers.`
    })
  }
  const repo = policy.repos.find((entry) => entry.repoId === body.repoId)
  if (!repo) {
    add({
      code: 'repo_not_allowed',
      field: 'repoId',
      message: `The host policy does not approve repo "${body.repoId}"; compose will not launch from an unapproved checkout.`
    })
  }
  if (!preset || !repo) {
    return { ok: false, gaps, requestSummary: requestSummary(body, preset ?? null, taskSha256) }
  }
  // Issue #188: the policy may name only the repo. Presence in `repos[]` is the whitelist; the
  // *paths* are host facts, so an omitted one is derived from the host's own registry and the
  // provenance of the value that is used is recorded either way.
  const resolved = await resolveRepoPlacement({ gap: add, repo, deps })
  if (!resolved) {
    return { ok: false, gaps, requestSummary: requestSummary(body, preset, taskSha256) }
  }
  if (gaps.length === 0) {
    validateSelection(body, preset, nowMs, add)
  }
  const handoff = schedulerHandoffGap(args.scheduler.inputSchema)
  if (handoff) {
    add(handoff)
  }

  // Issue #190: the policy may register several prepared starting commits and the draft names one
  // (or none, which means the registered default). One trial has exactly one scaffold: this resolver
  // returns one candidate and the plan carries one `baseline.scaffoldSha`, so a per-peer choice can
  // never be threaded in later without failing the guard below.
  const scaffold = resolveScaffold({ repo, body, gap: add })
  let scaffoldReachable = false
  if (scaffold !== null) {
    scaffoldReachable = await deps.scaffoldReachable(resolved.repoPath, scaffold.sha)
    if (!scaffoldReachable) {
      add({
        code: 'scaffold_unreachable',
        field: 'scaffoldId',
        message:
          `The selected scaffold "${scaffold.scaffoldId}" (${scaffold.sha}) is not a commit ` +
          `reachable from ${resolved.repoPath}, so provision could not check it out. Register a ` +
          'commit this checkout actually contains, or pick another candidate.',
        detail: {
          repoId: repo.repoId,
          scaffoldId: scaffold.scaffoldId,
          sha: scaffold.sha
        }
      })
    }
  }

  const directories = resolveDirectories({
    gap: add,
    body,
    draft: args.draft,
    repo: resolved,
    policy,
    deps
  })
  const baseSha = await deps.resolveBaseSha(resolved.repoPath, body.baseRef)
  if (baseSha === null) {
    add({
      code: 'baseline_unresolvable',
      field: 'baseRef',
      message: `"${body.baseRef}" does not resolve to a commit in ${resolved.repoPath}; pick a ref this host can read. A launch pins the full SHA, never "whatever the ref means later".`,
      detail: { repoPath: resolved.repoPath, baseRef: body.baseRef }
    })
  }

  const grants = matchGrants({ add, body, preset, repo, policy, taskSha256, nowMs, deps })
  if (
    gaps.length > 0 ||
    !directories ||
    baseSha === null ||
    scaffold === null ||
    !scaffoldReachable
  ) {
    return { ok: false, gaps, requestSummary: requestSummary(body, preset, taskSha256) }
  }

  const members = buildMembers(body, grants)
  // Guard, not a preference: a member-level scaffold is a bug. The schema has no such field, and
  // this re-check makes a future edit that adds one fail here instead of producing a trial whose
  // peers start from different commits.
  const inconsistent = scaffoldConsistencyGap(members, scaffold.sha)
  if (inconsistent) {
    add(inconsistent)
    return { ok: false, gaps, requestSummary: requestSummary(body, preset, taskSha256) }
  }
  const plan: PeerTrialPlan = {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    trialId: trialIdFor(args.draft.draftId, body, taskSha256),
    task: { prompt: body.prompt, promptSha256: peerTrialPromptSha256(body.prompt) },
    runtime: preset.runtime,
    baseline: { repo: resolved.repoPath, baseSha, scaffoldSha: scaffold.sha },
    members,
    limits: {
      maxWorkers: body.maxWorkers,
      controllerLimit: preset.limits.controllerLimit,
      launchSkewMs: preset.limits.launchSkewMs,
      startupTimeoutMs: preset.limits.startupTimeoutMs,
      perWorkerDurationMs: body.durationMinutes * 60_000,
      trialDeadlineAt: body.deadlineAt,
      stopGraceMs: preset.limits.stopGraceMs,
      evaluatorDrainMs: preset.limits.evaluatorDrainMs
    },
    budget:
      preset.budget.maxCostUnits === null
        ? { maxSubmissions: body.budgetMaxSubmissions }
        : {
            maxSubmissions: body.budgetMaxSubmissions,
            maxCostUnits: preset.budget.maxCostUnits
          },
    board: { enabled: body.boardEnabled },
    evaluator: preset.evaluator,
    selection: preset.selection
  }
  const planSha256 = peerTrialPlanSha256ForClient(plan)
  // Issue #190: `baseline.scaffoldSha` is part of the plan, so switching scaffolds changes
  // `planSha256` and therefore the idempotency key. A confirmation already bound to the old
  // scaffold is not the same request as one for the new scaffold; treating this as a bug and
  // forcing the old hash would launch the wrong commit.
  const resolution: PeerComposeResolution = {
    draftId: args.draft.draftId,
    revision: args.draft.revision,
    taskSha256,
    preset: { presetId: preset.presetId, label: preset.label },
    repo: {
      repoId: repo.repoId,
      repoPath: resolved.repoPath,
      repoPathSource: resolved.repoPathSource,
      baseRef: body.baseRef,
      baseSha
    },
    scaffold: {
      scaffoldId: scaffold.scaffoldId,
      sha: scaffold.sha,
      ...(scaffold.sourceBaseSha === undefined ? {} : { sourceBaseSha: scaffold.sourceBaseSha }),
      source: 'host_policy'
    },
    population: {
      peers: members.length,
      boardEnabled: body.boardEnabled,
      maxWorkers: body.maxWorkers,
      durationMinutes: body.durationMinutes,
      runs: new Set(members.map((member) => member.group)).size,
      controllers: Math.min(
        preset.limits.controllerLimit,
        new Set(members.map((member) => member.group)).size
      )
    },
    budget: {
      maxSubmissions: body.budgetMaxSubmissions,
      maxCostUnits: preset.budget.maxCostUnits
    },
    deadlineAt: body.deadlineAt,
    // Distinct grants, not one row per member: a Board ON team has one grant covering every peer,
    // and the review says so instead of implying N approvals.
    grants: [...new Map(grants.map((grant) => [grant.grantId, grant])).values()].map((grant) => ({
      grantId: grant.grantId,
      recordPath: grant.ref.path,
      recordSha256: grant.ref.sha256,
      scope: grant.scope
    })),
    directories: {
      trialDir: directories.workingDir,
      workspaceRoot: directories.workspaceRoot,
      workspaceRootSource: resolved.workspaceRootSource,
      archiveRoot: directories.archiveRoot,
      // The Runner owns the slug and registers the leaf; predicting one here would be a second,
      // possibly disagreeing naming rule.
      archiveLeafPattern: `trial-<trialId>-<slug> under the archive root`
    },
    scheduler: { policyRefs: args.scheduler.refs, inputSchema: 2 },
    policy: { policyId: policy.policyId },
    notes: composeNotes({
      body,
      preset,
      plan,
      archiveRoot: directories.archiveRoot,
      repoPathSource: resolved.repoPathSource,
      workspaceRootSource: resolved.workspaceRootSource,
      mismatches: resolved.mismatches
    })
  }
  return {
    ok: true,
    prepared: {
      resolution,
      plan,
      planSha256,
      idempotencyKey: peerTrialIdempotencyKey(planSha256, directories.workingDir, directories.archiveRoot),
      workingDir: directories.workingDir,
      archiveRoot: directories.archiveRoot,
      schedulerRefs: args.scheduler.refs,
      grantExpiries: grants
        .map((grant) => deps.grantState(grant.grantId).expiresAt)
        .filter((value): value is string => value !== null),
      reviewDigest: reviewDigestOf({
        resolution,
        planSha256,
        policyDigest: args.policyDigest,
        workspaceRoot: directories.workspaceRoot
      })
    }
  }
}

function validateSelection(
  body: PeerComposeDraftBody,
  preset: PeerComposePreset,
  nowMs: number,
  add: (gap: PeerComposeGap) => void
): void {
  if (body.peers > preset.peers.max) {
    add({
      code: 'peers_out_of_range',
      field: 'peers',
      message: `This preset approves at most ${preset.peers.max} peer(s); ${body.peers} would be a population nobody approved.`
    })
  }
  if (body.maxWorkers > body.peers) {
    add({
      code: 'peers_out_of_range',
      field: 'maxWorkers',
      message: `max_workers (${body.maxWorkers}) may not exceed the ${body.peers} planned peer(s).`
    })
  } else if (body.boardEnabled && body.maxWorkers !== body.peers) {
    add({
      code: 'peers_out_of_range',
      field: 'maxWorkers',
      message: `A Board ON team of ${body.peers} is admitted as a whole, so max_workers must be exactly ${body.peers}.`
    })
  }
  if (body.durationMinutes > preset.durationMinutes.max) {
    add({
      code: 'preset_over_duration',
      field: 'durationMinutes',
      message: `This preset allows at most ${preset.durationMinutes.max} minute(s) per Worker; ${body.durationMinutes} is not approved.`
    })
  }
  if (body.budgetMaxSubmissions > preset.budget.maxSubmissions) {
    add({
      code: 'preset_over_budget',
      field: 'budgetMaxSubmissions',
      message: `This preset approves at most ${preset.budget.maxSubmissions} submission(s); ${body.budgetMaxSubmissions} is not approved.`
    })
  }
  const deadlineMs = Date.parse(body.deadlineAt)
  if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) {
    add({
      code: 'deadline_invalid',
      field: 'deadlineAt',
      message: 'The absolute trial deadline must be a future instant with an explicit offset.'
    })
    return
  }
  if (nowMs + body.durationMinutes * 60_000 > deadlineMs) {
    add({
      code: 'deadline_invalid',
      field: 'deadlineAt',
      message:
        'The per-Worker allowance runs past the absolute trial deadline, so the last Worker could ' +
        'never use the time this draft requests. Shorten the allowance or move the deadline.'
    })
  }
}

type ResolvedRepoPlacement = {
  repoId: string
  repoPath: string
  repoPathSource: PeerComposePathSource
  workspaceRoot: string
  workspaceRootSource: PeerComposePathSource
  /** Paths the document names that disagree with the ones this host derives. Reported, never used. */
  mismatches: string[]
}

/**
 * Decide which checkout and which workspace root this launch will use (issue #188).
 *
 * The policy may name both, one or neither. A named value always wins — an existing deployment's
 * file is not re-interpreted by an upgrade — and a value the document omits is derived from this
 * host's own repo registry. Neither being available is a named gap, not an exception and not an
 * empty string: the review cannot launch from a path it does not have.
 *
 * When both exist and disagree, the file value is used *and* the disagreement is returned for the
 * resolution notes. Silently preferring one would make the frozen snapshot claim a path the policy
 * never approved, or ignore the deployment's explicit choice; refusing would turn a drift warning
 * into a launch block nobody asked for. Reporting is the only option that keeps both facts visible.
 */
async function resolveRepoPlacement(args: {
  gap: (gap: PeerComposeGap) => void
  repo: { repoId: string; repoPath?: string; workspaceRoot?: string }
  deps: PeerComposeResolveDeps
}): Promise<ResolvedRepoPlacement | null> {
  const { gap, repo, deps } = args
  let facts: PeerComposeHostRepoFacts | null = null
  let registryError: string | null = null
  try {
    facts = await deps.hostRepoFacts(repo.repoId)
  } catch (error) {
    // A host that throws when asked is a host that cannot answer. The gap below names the registry,
    // so the caller is not handed an exception it would have to decode into a field.
    registryError = error instanceof Error ? error.message : String(error)
  }
  const repoPath = repo.repoPath ?? facts?.repoPath ?? null
  const workspaceRoot = repo.workspaceRoot ?? facts?.workspaceRoot ?? null
  // A registry answer about a *different* repo is not an answer for this one: using it would bind
  // the launch to a checkout and root nobody reviewed.
  const foreignId = facts !== null && facts.repoId !== repo.repoId
  if (repoPath === null || workspaceRoot === null || foreignId) {
    // Only an omitted value can be missing: a named one was validated as an absolute path by the
    // policy schema, so the gap names exactly the field the host has to supply.
    const missing = [
      repoPath === null ? 'repoPath' : null,
      workspaceRoot === null ? 'workspaceRoot' : null
    ].filter((field): field is string => field !== null)
    gap({
      code: 'repo_registry_unavailable',
      // A single missing field is named so the gap points at one knob; two (or a foreign registry
      // answer) are an entry-level fact.
      field: !foreignId && missing.length === 1 ? `repos.${missing[0]}` : 'repos',
      message:
        foreignId
          ? `This host's registry answered for repo "${facts?.repoId}" when asked about ` +
            `"${repo.repoId}". Compose does not launch from a checkout nobody named.`
          : `The policy names no ${missing.join(' and no ')} for repo "${repo.repoId}", and this ` +
            "execution host's repo registry cannot supply it. Compose will not guess a path: " +
            'register the repo on this host, or name the path in the policy.',
      detail: {
        repoId: repo.repoId,
        ...(missing.length === 0 ? {} : { missing }),
        ...(foreignId ? { reportedRepoId: facts?.repoId ?? null } : {}),
        ...(registryError === null ? {} : { registryError })
      }
    })
    return null
  }
  // A registry that answers with a relative or empty path has not answered: both values are used to
  // allocate a directory, so an unresolved one must not become a path alias.
  const unusable = [
    isAbsolute(repoPath) ? null : `repoPath "${repoPath}"`,
    isAbsolute(workspaceRoot) ? null : `workspaceRoot "${workspaceRoot}"`
  ].filter((value): value is string => value !== null)
  if (unusable.length > 0) {
    gap({
      code: 'repo_registry_unavailable',
      field: 'repos',
      message:
        `This host's registry answered for repo "${repo.repoId}" with a value that is not an ` +
        `absolute path (${unusable.join(', ')}). Compose does not resolve it against the current ` +
        'directory: the trial directory has to land under a root the host can name.',
      detail: { repoId: repo.repoId, unusable }
    })
    return null
  }
  const mismatches: string[] = []
  if (repo.repoPath !== undefined && facts && repo.repoPath !== facts.repoPath) {
    mismatches.push(
      `The policy's repoPath for ${repo.repoId} is ${repo.repoPath}, but this host has that repo at ` +
        `${facts.repoPath}. The policy value is used; the difference is reported, not applied.`
    )
  }
  if (repo.workspaceRoot !== undefined && facts && repo.workspaceRoot !== facts.workspaceRoot) {
    mismatches.push(
      `The policy's workspaceRoot for ${repo.repoId} is ${repo.workspaceRoot}, but this host's ` +
        `placement rules produce ${facts.workspaceRoot}. The policy value is used; the difference ` +
        'is reported, not applied.'
    )
  }
  return {
    repoId: repo.repoId,
    repoPath,
    repoPathSource: repo.repoPath === undefined ? 'host_registry' : 'policy',
    workspaceRoot,
    workspaceRootSource: repo.workspaceRoot === undefined ? 'host_registry' : 'policy',
    mismatches
  }
}

/**
 * Choose the one starting commit this trial will use (issue #190).
 *
 * Precedence: an explicit draft `scaffoldId` must match a registered candidate (`scaffold_unknown`
 * otherwise); an omitted id takes the candidate marked `default`. No candidates is `scaffold_missing`,
 * which is a different repair: register one, rather than pick a different one.
 *
 * Reachability is checked by the caller against the repo this review actually resolved, because a
 * candidate can be registered while its commit is not in *this* checkout (a shallow clone, a moved
 * repo, a deleted branch). The draft cannot bypass this by naming an id: the candidate it selects is
 * always the one probed.
 */
function resolveScaffold(args: {
  repo: { repoId: string; scaffoldSha?: string | null; scaffolds?: PeerComposeScaffold[] }
  body: PeerComposeDraftBody
  gap: (gap: PeerComposeGap) => void
}): PeerComposeScaffold | null {
  const { repo, body, gap } = args
  const candidates = peerComposeRepoScaffolds(repo)
  if (candidates.length === 0) {
    gap({
      code: 'scaffold_missing',
      field: 'repoId',
      message:
        `The host has no approved scaffold commit for repo "${repo.repoId}". Compose does not guess ` +
        '`scaffoldSha = baseSha`: the two are different facts and only the first is approved.',
      detail: { repoId: repo.repoId }
    })
    return null
  }
  if (body.scaffoldId !== undefined) {
    const chosen = candidates.find((candidate) => candidate.scaffoldId === body.scaffoldId)
    if (!chosen) {
      gap({
        code: 'scaffold_unknown',
        field: 'scaffoldId',
        message:
          `The draft names scaffold "${body.scaffoldId}", which repo "${repo.repoId}" does not ` +
          `register. This repo offers: ${candidates.map((candidate) => candidate.scaffoldId).join(', ')}.`,
        detail: {
          repoId: repo.repoId,
          scaffoldId: body.scaffoldId,
          available: candidates.map((candidate) => candidate.scaffoldId)
        }
      })
      return null
    }
    return chosen
  }
  // The schema guarantees exactly one default for the `scaffolds` spelling; the legacy one-candidate
  // spelling is synthesized with `default: true`, so the fallback only covers a future shape that
  // bypasses the schema (an internal caller) and still avoids picking a random candidate.
  const chosen = candidates.find((candidate) => candidate.default === true) ?? candidates[0]
  return chosen ?? null
}

/**
 * One trial, one scaffold (issue #190). The plan's baseline carries a single `scaffoldSha`, and a
 * member has no scaffold field of its own. This is the guard that keeps it that way: it is called
 * from `preparePeerCompose` and exported so a test can prove a per-member choice would be refused
 * rather than silently ignored.
 */
export function scaffoldConsistencyGap(
  members: PeerTrialPlanMember[],
  scaffoldSha: string
): PeerComposeGap | null {
  const carriers = members.filter(
    (member) => 'scaffoldSha' in member || 'scaffoldId' in member
  )
  if (carriers.length === 0) {
    return null
  }
  return {
    code: 'scaffold_inconsistent',
    field: 'scaffoldId',
    message:
      `A trial has one scaffold (${scaffoldSha}), so a member-level scaffold choice is refused. ` +
      'Every peer in this trial starts from the same cleaned commit.',
    detail: { scaffoldSha, members: carriers.length }
  }
}

type ResolvedDirectories = { workingDir: string; workspaceRoot: string; archiveRoot: string }

function resolveDirectories(args: {
  gap: (gap: PeerComposeGap) => void
  body: PeerComposeDraftBody
  draft: { draftId: string; revision: number }
  repo: ResolvedRepoPlacement
  policy: PeerComposeHostPolicy
  deps: PeerComposeResolveDeps
}): ResolvedDirectories | null {
  const { gap, body, draft, repo, policy, deps } = args
  if (!isAbsolute(repo.workspaceRoot)) {
    gap({
      code: 'policy_invalid',
      field: 'repos.workspaceRoot',
      message: `The policy's workspace root for ${repo.repoId} is not an absolute path.`
    })
    return null
  }
  const workspaceRoot = resolveRealPath(repo.workspaceRoot, deps.fs)
  const trialKey = trialKeyFor(draft.draftId, draft.revision, body)
  const workingDir = resolveRealPath(
    join(workspaceRoot, '.orca', 'peer', draft.draftId, trialKey),
    deps.fs
  )
  if (workingDir !== workspaceRoot && !isNested(workspaceRoot, workingDir)) {
    gap({
      code: 'workspace_root_outside_policy',
      field: 'repoId',
      message:
        'The allocated trial directory escapes the host-approved workspace root (a symlink or a ' +
        'path alias). The host allocates the directory; a task may not reach outside it.'
    })
    return null
  }
  if (!isAbsolute(policy.archiveRoot)) {
    gap({
      code: 'policy_invalid',
      field: 'archiveRoot',
      message: 'The policy archive root is not an absolute path on the execution host.'
    })
    return null
  }
  const archiveRoot = resolveRealPath(policy.archiveRoot, deps.fs)
  if (!deps.fs.exists(archiveRoot) || !deps.fs.isDirectory(archiveRoot)) {
    gap({
      code: 'archive_unconfigured',
      field: 'archiveRoot',
      message:
        'This execution host has no usable persistent archive root. Evidence must outlive the ' +
        'working directory, so compose refuses instead of falling back to a temporary directory ' +
        'or a Worker checkout.',
      detail: { archiveRoot }
    })
    return null
  }
  if (!deps.fs.isWritable(archiveRoot)) {
    gap({
      code: 'archive_unconfigured',
      field: 'archiveRoot',
      message: `The archive root ${archiveRoot} is not writable by this execution host.`,
      detail: { archiveRoot }
    })
    return null
  }
  if (workingDir === archiveRoot || isNested(workingDir, archiveRoot) || isNested(archiveRoot, workingDir)) {
    gap({
      code: 'archive_overlaps_working_dir',
      field: 'archiveRoot',
      message:
        'The archive root and the trial working directory may be neither equal nor nested: one is ' +
        'thrown away with the host, the other must survive it.',
      detail: { workingDir, archiveRoot }
    })
    return null
  }
  return { workingDir, workspaceRoot, archiveRoot }
}

type MatchedGrant = { grantId: string; ref: PeerTrialRef; scope: 'team' | 'peer'; memberId: string }

function matchGrants(args: {
  add: (gap: PeerComposeGap) => void
  body: PeerComposeDraftBody
  preset: PeerComposePreset
  repo: { repoId: string }
  policy: PeerComposeHostPolicy
  taskSha256: string
  nowMs: number
  deps: PeerComposeResolveDeps
}): MatchedGrant[] {
  const { add, body, repo, policy, nowMs, deps } = args
  const objectiveHash = hashCanonical(body.prompt)
  const rejected: PeerComposeGap[] = []
  const usable: { grantId: string; ref: PeerTrialRef; maxWorkers: number }[] = []
  for (const entry of policy.approvedGrants) {
    let content: string
    try {
      content = deps.readFile(entry.record.path)
    } catch {
      rejected.push({
        code: 'grant_record_invalid',
        field: 'approvedGrants',
        message: `The approved grant record ${entry.record.path} cannot be read on this host.`,
        detail: { grantId: entry.grantId }
      })
      continue
    }
    if (sha256Text(content) !== entry.record.sha256) {
      rejected.push({
        code: 'grant_record_invalid',
        field: 'approvedGrants',
        message: `The approved grant record ${entry.record.path} changed after the host pinned it.`,
        detail: { grantId: entry.grantId }
      })
      continue
    }
    const document = parseJson(content)
    const parsed = startGrantSubmittedSchema.safeParse(document)
    if (!parsed.success || parsed.data.grantId !== entry.grantId) {
      rejected.push({
        code: 'grant_record_invalid',
        field: 'approvedGrants',
        message: `The pinned record for grant ${entry.grantId} is not a start_grant submission for that grant.`,
        detail: { grantId: entry.grantId }
      })
      continue
    }
    const state = deps.grantState(entry.grantId)
    if (!state.exists) {
      rejected.push({
        code: 'grant_missing',
        field: 'approvedGrants',
        message: `The policy approves grant ${entry.grantId}, but this host has no such minted grant.`,
        detail: { grantId: entry.grantId }
      })
      continue
    }
    if (state.revoked) {
      rejected.push({
        code: 'grant_revoked',
        field: 'approvedGrants',
        message: `Grant ${entry.grantId} was withdrawn; a withdrawn approval never starts a trial.`,
        detail: { grantId: entry.grantId }
      })
      continue
    }
    if (state.boundRunId) {
      rejected.push({
        code: 'grant_already_bound',
        field: 'approvedGrants',
        message: `Grant ${entry.grantId} already covers Run ${state.boundRunId}; one grant is one Run.`,
        detail: { grantId: entry.grantId, runId: state.boundRunId }
      })
      continue
    }
    if (state.expiresAt && Date.parse(state.expiresAt) <= nowMs) {
      rejected.push({
        code: 'grant_expired',
        field: 'approvedGrants',
        message: `Grant ${entry.grantId} expired at ${state.expiresAt}.`,
        detail: { grantId: entry.grantId, deadline: state.expiresAt }
      })
      continue
    }
    const objectiveMatches =
      parsed.data.objectiveHash === objectiveHash && parsed.data.objectiveText === body.prompt
    if (!objectiveMatches) {
      continue
    }
    const scope = state.repoScopes[repo.repoId]
    if (scope === undefined) {
      rejected.push({
        code: 'grant_repo_scope_mismatch',
        field: 'approvedGrants',
        message: `Grant ${entry.grantId} does not cover repo ${repo.repoId}.`,
        detail: { grantId: entry.grantId, repoId: repo.repoId }
      })
      continue
    }
    usable.push({
      grantId: entry.grantId,
      ref: entry.record,
      maxWorkers: state.maxWorkers ?? parsed.data.maxWorkers
    })
  }
  if (usable.length === 0) {
    // A rejection for a *matching objective* is the actionable gap; otherwise nothing approved this
    // task at all. Report the latter as missing authorization, with the rejected detail attached.
    const objectiveGap = rejected[0]
    add(
      objectiveGap ?? {
        code: 'grant_missing',
        field: 'prompt',
        message:
          'No approved grant on this host names this task text as its objective hash. Compose ' +
          'never mints one: copy the request summary and have an authorized party approve it first.',
        detail: { objectiveHash, approvedGrants: policy.approvedGrants.length }
      }
    )
    return []
  }
  if (body.boardEnabled) {
    const team = usable.find((candidate) => candidate.maxWorkers >= body.peers)
    if (!team) {
      add({
        code: 'grant_worker_limit',
        field: 'peers',
        message:
          `Board ON needs one team grant whose max_workers covers all ${body.peers} peer(s); the ` +
          `matching grant(s) allow at most ${Math.max(...usable.map((entry) => entry.maxWorkers))}.`,
        detail: { peers: body.peers }
      })
      return []
    }
    return Array.from({ length: body.peers }, (_unused, index) => ({
      grantId: team.grantId,
      ref: team.ref,
      scope: 'team' as const,
      memberId: `peer-${index + 1}`
    }))
  }
  if (usable.length < body.peers) {
    add({
      code: 'grant_missing',
      field: 'peers',
      message:
        `Board OFF starts one Run per peer, so it needs one distinct approved grant per peer; this ` +
        `host matched ${usable.length} for ${body.peers} peer(s).`,
      detail: { matched: usable.length, peers: body.peers }
    })
    return []
  }
  return usable.slice(0, body.peers).map((entry, index) => ({
    grantId: entry.grantId,
    ref: entry.ref,
    scope: 'peer' as const,
    memberId: `peer-${index + 1}`
  }))
}

function buildMembers(body: PeerComposeDraftBody, grants: MatchedGrant[]): PeerTrialPlanMember[] {
  if (body.boardEnabled) {
    const team = grants[0]
    if (!team) {
      throw new Error('compose_team_grant_missing_after_match')
    }
    return grants.map((grant, index) => ({
      memberId: grant.memberId,
      group: 'team',
      order: index,
      grantRef: grant.ref
    }))
  }
  // Board OFF: one group per peer is the only shape the Runner accepts.
  return grants.map((grant) => ({
    memberId: grant.memberId,
    group: grant.memberId,
    order: 0,
    grantRef: grant.ref
  }))
}

/**
 * Deterministic so review, confirm and a retry after a crash name the same directory.
 *
 * Issue #190: the selected scaffold lives in the draft body, so changing it forces a draft save,
 * which increments `revision`. Because the revision is part of this key, a trial that starts from a
 * different scaffold gets a different directory instead of reusing the previous population's. That
 * is deliberate: repurposing a directory a previous trial already wrote would mix two baselines.
 */
export function trialKeyFor(draftId: string, revision: number, body: PeerComposeDraftBody): string {
  return `trial-${sha256Text(`${draftId}\n${revision}\n${body.prompt}`).slice(0, 12)}`
}

function trialIdFor(draftId: string, body: PeerComposeDraftBody, taskSha256: string): string {
  const shape = body.boardEnabled ? 'team' : 'ind'
  const id = `peer-${shape}${body.peers}-w${body.maxWorkers}-${sha256Text(`${draftId}\n${taskSha256}`).slice(0, 8)}`
  return id.length <= 128 ? id : id.slice(0, 128)
}

function composeNotes(args: {
  body: PeerComposeDraftBody
  preset: PeerComposePreset
  plan: PeerTrialPlan
  archiveRoot: string
  repoPathSource: PeerComposePathSource
  workspaceRootSource: PeerComposePathSource
  mismatches: string[]
}): string[] {
  const { body, preset, plan, archiveRoot, repoPathSource, workspaceRootSource } = args
  const notes: string[] = []
  notes.push(
    plan.board.enabled
      ? 'Board ON: one team Run, one grant, one controller; the team is admitted as a whole.'
      : `Board OFF: ${plan.members.length} independent Runs; at most ` +
          `${Math.min(preset.limits.controllerLimit, plan.members.length)} controllers exist at once.`
  )
  notes.push(
    `max_workers=${plan.limits.maxWorkers} counts every agent this trial starts, across all of its Runs.`
  )
  notes.push(
    `The absolute trial deadline is ${plan.limits.trialDeadlineAt}; a shorter Worker allowance does ` +
      'not move it and a longer one is cut off by it.'
  )
  notes.push(
    `Confirmation does not merge, deploy or approve anything else: the trial starts ${plan.members.length} ` +
      `peer(s) under preset "${preset.label}".`
  )
  notes.push(
    `Evidence is archived under ${archiveRoot}; the Runner registers the trial's leaf directory ` +
      'there and a retry reuses it.'
  )
  notes.push(
    plan.evaluator === null
      ? 'No evaluator is configured, so the trial records results without a score or a ranking.'
      : `Evaluator "${plan.evaluator.adapter}" scores submissions; selection stays ${
          plan.selection.direction
        }.`
  )
  notes.push(
    body.budgetMaxSubmissions > 0
      ? `Submission limit: ${body.budgetMaxSubmissions}. This is a count, not a currency.`
      : 'Submission limit: 0'
  )
  // Issue #188: a reader of the review has to be able to tell an approved path from a derived one,
  // and a disagreement between the two is a fact about this host, not a reason to refuse. The
  // snapshot keeps the resolved value together with the source that supplied it.
  if (repoPathSource === 'host_registry' || workspaceRootSource === 'host_registry') {
    const derived = [
      repoPathSource === 'host_registry' ? 'the repo path' : null,
      workspaceRootSource === 'host_registry' ? 'the workspace root' : null
    ]
      .filter((value): value is string => value !== null)
      .join(' and ')
    notes.push(
      `This host derived ${derived} from its own repo registry, not from the policy file; the ` +
        'review and the snapshot record that source next to the value.'
    )
  }
  for (const mismatch of args.mismatches) {
    notes.push(mismatch)
  }
  return notes
}

export function reviewDigestOf(input: {
  resolution: PeerComposeResolution
  planSha256: string
  policyDigest: string
  workspaceRoot: string
}): string {
  // This digest hashes the whole resolution, so any field added to it (issue #188 added
  // `repo.repoPathSource` and `directories.workspaceRootSource`) changes the value a review token
  // names. That is safe by construction: the token lives five minutes in this host's own database
  // and is minted and checked by the same build, so an older token simply stops matching and the
  // confirm reports `review_stale` instead of applying a different resolution. The frozen plan —
  // and therefore `planSha256` — does not include this object and is unaffected.
  return sha256Text(
    JSON.stringify({
      resolution: input.resolution,
      planSha256: input.planSha256,
      policyDigest: input.policyDigest,
      workspaceRoot: input.workspaceRoot
    })
  )
}

function requestSummary(
  body: PeerComposeDraftBody,
  preset: PeerComposePreset | null,
  taskSha256: string
): string {
  return [
    `Peer launch request (preset ${preset ? preset.presetId : body.presetId})`,
    `repo: ${body.repoId}`,
    `base ref: ${body.baseRef}`,
    `task sha256: ${taskSha256}`,
    `population: ${body.peers} peer(s), board ${body.boardEnabled ? 'ON' : 'OFF'}, max_workers ${body.maxWorkers}`,
    `per-Worker allowance: ${body.durationMinutes} minute(s)`,
    `absolute deadline: ${body.deadlineAt}`,
    `submission limit: ${body.budgetMaxSubmissions}`,
    '',
    'This summary requests approval. It is not an approval and it starts nothing.'
  ].join('\n')
}

function parseJson(content: string): unknown {
  try {
    return JSON.parse(content) as unknown
  } catch {
    return undefined
  }
}

/** `readlink -f` semantics for a path whose tail may not exist yet. */
export function resolveRealPath(value: string, fs: PeerComposeFsFacts): string {
  const absolute = resolve(value)
  let probe = absolute
  const suffix: string[] = []
  while (!fs.exists(probe)) {
    const parent = resolve(probe, '..')
    if (parent === probe) {
      return absolute
    }
    suffix.unshift(probe.slice(parent.length).replace(/^[/\\]+/, ''))
    probe = parent
  }
  try {
    return resolve(fs.realpath(probe), ...suffix)
  } catch {
    return absolute
  }
}

/** Containment that follows the host's separator, so a Windows path is not refused as "outside". */
export function isNested(parent: string, child: string): boolean {
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  return child.startsWith(prefix)
}
