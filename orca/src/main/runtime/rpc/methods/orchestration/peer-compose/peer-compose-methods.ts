import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { RpcContext } from '../../../core'
import { defineMethod } from '../../../core'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import type {
  PeerComposeDraftBody,
  PeerComposeGap,
  PeerComposeLaunchReceipt,
  PeerComposeVerification
} from '../../../../../../shared/peer-compose'
import {
  PEER_COMPOSE_RUNTIME_CAPABILITY,
  PEER_COMPOSE_REVIEW_TTL_MS,
  PeerComposeDraftBodySchema,
  peerComposeRepoScaffolds
} from '../../../../../../shared/peer-compose'
import type {
  PeerComposeDraftRecord,
  PeerComposeOperationRecord
} from '../../../../orchestration/db/peer-compose-store'
import type { OrchestrationDb } from '../../../../orchestration/db'
import { PEER_TRIAL_SCHEMA_VERSION } from '../../../../../../shared/peer-trial'
import { peerTrialPromptSha256 } from '../../../../../../shared/peer-trial-plan-hash'
import { assertPeerEnvelope, parsePeerBody } from '../peer/peer-refusal'
import { assertPeerControllerRoleAvailable } from '../peer/peer-runtime-support'
import { PeerBridgeRawParams } from '../../../../../../shared/rpc-contract/orchestration-peer-params'
import { runPeerLaunch } from '../peer/peer-launch-method'
import type { PeerComposePrepared, PeerComposeResolveDeps } from './peer-compose-resolve'
import { preparePeerCompose } from './peer-compose-resolve'
import {
  loadPeerComposeHostPolicy,
  peerComposeRefusal,
  schedulerHandoffGap,
  sha256Text
} from './peer-compose-policy'
import { defaultPeerComposeDeps, ensurePeerComposeTrialDirectory } from './peer-compose-defaults'

/**
 * The five `orchestration.peer-compose.v1` methods (issue #168).
 *
 * The flow is `options → draftSave → draftReview → confirm → result`. Review is read-only: it
 * creates no directory, terminal, Run or grant, and the only row it writes is a short-lived token
 * that binds the resolution to a later confirm. Confirm is the single place with side effects; it
 * records the operation *before* anything exists, then re-resolves and compares, so a stale review,
 * a double click, a second window or a lost response all resolve to one launch.
 */

const OPTIONS_KEYS = ['schemaVersion'] as const
const DRAFT_SAVE_KEYS = ['schemaVersion', 'draftId', 'expectedRevision', 'draft'] as const
const DRAFT_REVIEW_KEYS = ['schemaVersion', 'draftId', 'revision'] as const
const CONFIRM_KEYS = ['schemaVersion', 'draftId', 'revision', 'reviewToken', 'operationId'] as const
const RESULT_KEYS = ['schemaVersion', 'operationId'] as const
const DRAFT_LIST_KEYS = ['schemaVersion'] as const
const DRAFT_READ_KEYS = ['schemaVersion', 'draftId'] as const

/** Test seams: the offline suite injects a resolver that never touches a real repository. */
export type PeerComposeSeams = {
  now?: () => number
  readFile?: (path: string) => string
  env?: NodeJS.ProcessEnv
  deps?: (ctx: RpcContext) => PeerComposeResolveDeps
  /** Lets a test stand in for the frozen bridge instead of spawning a scheduler. */
  launch?: (params: unknown, ctx: RpcContext) => Promise<Awaited<ReturnType<typeof runPeerLaunch>>>
  /** Directory preparation seam, so a test can refuse it without touching the filesystem. */
  ensureDirectory?: (args: {
    workingDir: string
    workspaceRoot: string
  }) => { ok: true } | { ok: false; reason: 'outside_workspace_root' | 'not_writable' }
}

export async function runPeerComposeOptions(
  params: unknown,
  _ctx: RpcContext,
  seams: PeerComposeSeams = {}
): Promise<unknown> {
  assertPeerEnvelope(params, OPTIONS_KEYS)
  const loaded = loadPeerComposeHostPolicy({ env: seams.env, readFile: seams.readFile })
  const controllerLaunch = controllerLaunchAvailable()
  if (!loaded.ok) {
    return {
      schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
      policy: null,
      capabilities: {
        peerCompose: true,
        controllerLaunch,
        schedulerHandoff: false
      },
      gaps: [...loaded.gaps, ...(controllerLaunch ? [] : [controllerLaunchGap()])]
    }
  }
  const handoffGap = schedulerHandoffGap(loaded.scheduler.inputSchema)
  const gaps: PeerComposeGap[] = []
  if (handoffGap) {
    gaps.push(handoffGap)
  }
  if (!controllerLaunch) {
    gaps.push(controllerLaunchGap())
  }
  return {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    policy: {
      policyId: loaded.policy.policyId,
      archiveRoot: loaded.policy.archiveRoot,
      schedulerInputSchema: loaded.scheduler.inputSchema,
      repos: loaded.policy.repos.map((repo) => {
        // Issue #190: the create screen needs the candidates to offer a choice, and the legacy
        // `scaffoldSha` comes back as a one-candidate list so the renderer has one shape to read.
        const scaffolds = peerComposeRepoScaffolds(repo)
        return {
          repoId: repo.repoId,
          // `null` is not a gap: it says this entry omits a value the host derives at review, and only
          // a review can tell whether the registry has it. The composer picks by `repoId` alone.
          repoPath: repo.repoPath ?? null,
          workspaceRoot: repo.workspaceRoot ?? null,
          scaffoldConfigured: scaffolds.length > 0,
          scaffolds
        }
      }),
      presets: loaded.policy.presets,
      approvedGrants: loaded.policy.approvedGrants.map((entry) => ({ grantId: entry.grantId }))
    },
    capabilities: {
      peerCompose: true,
      controllerLaunch,
      schedulerHandoff: handoffGap === null
    },
    gaps
  }
}

export async function runPeerDraftSave(
  params: unknown,
  ctx: RpcContext,
  _seams: PeerComposeSeams = {}
): Promise<unknown> {
  const envelope = assertPeerEnvelope(params, DRAFT_SAVE_KEYS)
  const draft = parsePeerBody(
    PeerComposeDraftBodySchema,
    envelope.draft,
    'peer_compose_draft_invalid',
    'The draft'
  )
  const draftId = envelope.draftId ?? null
  const expectedRevision = envelope.expectedRevision ?? null
  if (draftId !== null && (typeof draftId !== 'string' || draftId.length === 0)) {
    peerComposeRefusal('peer_compose_draft_invalid', 'draftId must be a string or null.', {
      field: 'draftId'
    })
  }
  if (
    expectedRevision !== null &&
    (typeof expectedRevision !== 'number' ||
      !Number.isInteger(expectedRevision) ||
      expectedRevision < 1)
  ) {
    peerComposeRefusal(
      'peer_compose_draft_invalid',
      'expectedRevision must be a positive integer or null.',
      { field: 'expectedRevision' }
    )
  }
  const taskSha256 = peerTrialPromptSha256(draft.prompt)
  try {
    const saved = ctx.runtime.getOrchestrationDb().savePeerComposeDraft({
      draftId: typeof draftId === 'string' ? draftId : null,
      expectedRevision: typeof expectedRevision === 'number' ? expectedRevision : null,
      repoId: draft.repoId,
      body: draft,
      taskSha256
    })
    return { schemaVersion: PEER_TRIAL_SCHEMA_VERSION, draft: saved.draft, replaced: saved.replaced }
  } catch (error) {
    const code = error instanceof Error ? error.message : String(error)
    if (code.startsWith('peer_compose_draft_')) {
      peerComposeRefusal(code, draftWriteMessage(code), { draftId })
    }
    throw error
  }
}

/**
 * List the drafts this execution host holds.
 *
 * Why the host and not the desktop: a draft names a repo, a preset and an approval the host
 * resolved. Reopening one after a restart (or on another window paired to the same host) is the
 * difference between a draft and a row nobody can return to.
 */
export async function runPeerDraftList(
  params: unknown,
  ctx: RpcContext
): Promise<unknown> {
  assertPeerEnvelope(params, DRAFT_LIST_KEYS)
  const drafts = ctx.runtime
    .getOrchestrationDb()
    .listPeerComposeDrafts()
    .map((draft) => ({
      draftId: draft.draftId,
      revision: draft.revision,
      repoId: draft.repoId,
      presetId: draft.body.presetId,
      promptExcerpt: draft.body.prompt.replace(/\s+/g, ' ').slice(0, 120),
      taskSha256: draft.taskSha256,
      updatedAt: draft.updatedAt
    }))
  return { schemaVersion: PEER_TRIAL_SCHEMA_VERSION, drafts }
}

/** Read one draft with its body and current revision, so a CAS update can name what it read. */
export async function runPeerDraftRead(
  params: unknown,
  ctx: RpcContext
): Promise<unknown> {
  const envelope = assertPeerEnvelope(params, DRAFT_READ_KEYS)
  const draftId = requireString(envelope.draftId, 'draftId')
  const draft = ctx.runtime.getOrchestrationDb().readPeerComposeDraft(draftId)
  if (!draft) {
    peerComposeRefusal(
      'peer_compose_draft_not_found',
      `No draft ${draftId} exists on this execution host; drafts are host state, so another host's draft is not readable.`,
      { draftId }
    )
  }
  return { schemaVersion: PEER_TRIAL_SCHEMA_VERSION, draft }
}

export async function runPeerDraftReview(
  params: unknown,
  ctx: RpcContext,
  seams: PeerComposeSeams = {}
): Promise<unknown> {
  const envelope = assertPeerEnvelope(params, DRAFT_REVIEW_KEYS)
  const draftId = requireString(envelope.draftId, 'draftId')
  const revision = requireRevision(envelope.revision)
  const db = ctx.runtime.getOrchestrationDb()
  const record = db.readPeerComposeDraft(draftId)
  if (!record) {
    peerComposeRefusal(
      'peer_compose_draft_not_found',
      `No draft ${draftId} exists on this execution host; drafts are host state, so another host's draft is not readable here.`,
      { draftId }
    )
  }
  if (record.revision !== revision) {
    peerComposeRefusal(
      'peer_compose_draft_revision_conflict',
      `Draft ${draftId} is at revision ${record.revision}, not ${revision}; the other window's edit is newer. Re-read before reviewing.`,
      { draftId, currentRevision: record.revision, reviewedRevision: revision }
    )
  }
  const loaded = loadPeerComposeHostPolicy({ env: seams.env, readFile: seams.readFile })
  if (!loaded.ok) {
    return blockedReview(draftId, revision, loaded.gaps, record.body, record.taskSha256)
  }
  const now = seams.now?.() ?? Date.now()
  const deps = resolveDeps(ctx, seams, now)
  const prepared = await preparePeerCompose({
    draft: { draftId, revision },
    body: record.body,
    taskSha256: record.taskSha256,
    policy: loaded.policy,
    policyDigest: loaded.digest,
    scheduler: loaded.scheduler,
    deps
  })
  if (!prepared.ok) {
    return blockedReview(draftId, revision, prepared.gaps, record.body, record.taskSha256)
  }
  const token = `peerreview_${randomBytes(16).toString('hex')}`
  const expiresAt = reviewExpiry({
    now,
    deadlineAt: record.body.deadlineAt,
    grantExpiries: prepared.prepared.grantExpiries
  })
  db.recordPeerReviewToken({
    token,
    draftId,
    revision,
    snapshotSha256: prepared.prepared.reviewDigest,
    expiresAt: expiresAt.toISOString()
  })
  return {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    outcome: 'reviewed',
    review: prepared.prepared.resolution,
    reviewToken: token,
    reviewTokenSha256: sha256Text(token),
    expiresAt: expiresAt.toISOString()
  }
}

export async function runPeerComposeConfirm(
  params: unknown,
  ctx: RpcContext,
  seams: PeerComposeSeams = {}
): Promise<unknown> {
  const envelope = assertPeerEnvelope(params, CONFIRM_KEYS)
  const draftId = requireString(envelope.draftId, 'draftId')
  const revision = requireRevision(envelope.revision)
  const reviewToken = requireString(envelope.reviewToken, 'reviewToken')
  const operationId = requireString(envelope.operationId, 'operationId')
  if (operationId.length > 128 || !/^[A-Za-z0-9._-]+$/.test(operationId)) {
    peerComposeRefusal(
      'peer_compose_operation_invalid',
      'operationId must be a path-safe identifier of at most 128 characters.',
      { field: 'operationId' }
    )
  }
  const db = ctx.runtime.getOrchestrationDb()
  const draft = db.readPeerComposeDraft(draftId)
  if (!draft) {
    peerComposeRefusal('peer_compose_draft_not_found', `No draft ${draftId} exists on this host.`, {
      draftId
    })
  }
  if (draft.revision !== revision) {
    peerComposeRefusal(
      'peer_compose_draft_revision_conflict',
      `Draft ${draftId} is at revision ${draft.revision}, not ${revision}; confirm cannot start an older revision.`,
      { draftId, currentRevision: draft.revision, confirmedRevision: revision }
    )
  }
  const now = seams.now?.() ?? Date.now()
  const payloadSha256 = sha256Text(`${draftId}\n${revision}\n${reviewToken}`)
  const claim = db.claimPeerComposeOperation({
    operationId,
    draftId,
    revision,
    payloadSha256
  })
  switch (claim.kind) {
    case 'conflict':
      peerComposeRefusal(
        'peer_compose_operation_conflict',
        `Operation ${operationId} was already used for another draft revision or payload. An operation id names one request; start the other confirmation under its own id.`,
        {
          operationId,
          recordedDraftId: claim.operation.draftId,
          recordedRevision: claim.operation.revision
        }
      )
      break
    case 'completed':
      return operationResult(
        claim.operation,
        claim.sameOperation
          ? replayMessage(claim.operation)
          : `Another confirmation (operation ${claim.operation.operationId}) already launched this draft revision, so this one adopts that launch instead of starting a second population.`
      )
    case 'inFlight':
      return resolveUnresolvedAttempt(db, claim.operation, {
        draftId,
        revision,
        draft,
        seams,
        now,
        ctx
      })
    case 'failed':
      return operationResult(
        claim.operation,
        claim.retryable
          ? 'That attempt did not record a launch on its operation row. Review the draft again and confirm with a new operation id: the host will adopt any launch it already recorded for this plan instead of starting a second trial, and will refuse if a snapshot exists without one.'
          : 'That attempt recorded a launch or a snapshot. Reviewing again is allowed, but the host will adopt a recorded launch or refuse on an unverifiable snapshot rather than start a second trial.'
      )
    case 'created':
      break
  }
  const operation = claim.operation
  const tokenRow = db.readPeerReviewToken(reviewToken)
  if (!tokenRow || tokenRow.draftId !== draftId || tokenRow.revision !== revision) {
    return failOperation(db, operation.operationId, [
      {
        code: 'review_token_invalid',
        field: 'reviewToken',
        message:
          'The review token does not belong to this draft revision. Review again; a token from another revision is not a shorter path to the same launch.'
      }
    ])
  }
  if (tokenRow.consumedAt !== null) {
    return failOperation(db, operation.operationId, [
      {
        code: 'review_token_invalid',
        field: 'reviewToken',
        message:
          'This review token was already used by another confirmation. Review again — a new review is allowed; silently extending the old token is not.'
      }
    ])
  }
  if (Date.parse(tokenRow.expiresAt) <= now) {
    return failOperation(db, operation.operationId, [
      {
        code: 'review_token_expired',
        field: 'reviewToken',
        message:
          'The review expired; review the draft again to bind a new token. Nothing was started and no grant was consumed.'
      }
    ])
  }
  const loaded = loadPeerComposeHostPolicy({ env: seams.env, readFile: seams.readFile })
  if (!loaded.ok) {
    return failOperation(db, operation.operationId, loaded.gaps)
  }
  const prepared = await preparePeerCompose({
    draft: { draftId, revision },
    body: draft.body,
    taskSha256: draft.taskSha256,
    policy: loaded.policy,
    policyDigest: loaded.digest,
    scheduler: loaded.scheduler,
    deps: resolveDeps(ctx, seams, now)
  })
  if (!prepared.ok) {
    return failOperation(db, operation.operationId, prepared.gaps)
  }
  if (prepared.prepared.reviewDigest !== tokenRow.snapshotSha256) {
    return failOperation(db, operation.operationId, [
      {
        code: 'review_stale',
        field: 'reviewToken',
        message:
          'The host configuration, baseline, grants or directories changed since this review. Review again; confirm does not quietly apply the approved values to a different resolution.'
      }
    ])
  }
  const existingLaunch = db.findPeerTrialLaunchByKey(prepared.prepared.idempotencyKey)
  if (existingLaunch) {
    // An earlier attempt reached the bridge; its durable row is the receipt. Adopt it rather than
    // asking the bridge a second time, and record this operation against that launch.
    db.consumePeerReviewToken(reviewToken)
    const adopted = db.markPeerComposeOperationCompleted(operation.operationId, {
      launchId: existingLaunch.launchId,
      planSha256: existingLaunch.planSha256,
      trialDir: prepared.prepared.workingDir,
      archiveRoot: prepared.prepared.archiveRoot,
      snapshotSha256: db.readPeerLaunchSnapshot(draftId, revision)?.snapshotSha256 ?? '',
      result: {
        schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
        launchId: existingLaunch.launchId,
        planSha256: existingLaunch.planSha256,
        adoptedFrom: 'peer_trial_launches',
        launchState: existingLaunch.state,
        receipt: launchReceiptFields({
          plan: prepared.prepared.plan,
          resolution: prepared.prepared.resolution,
          acceptedAt: new Date(now).toISOString()
        })
      }
    })
    return operationResult(
      adopted,
      `The host already recorded launch ${existingLaunch.launchId} for this exact plan (state ${existingLaunch.state}). It was adopted, not started again; read it with peerStatus.`,
      'launch_recorded'
    )
  }
  // A failed row that names a launch is a pointer to verify, not a verdict: an attempt may have
  // recorded the id before it crashed. Only the bridge's row can prove that launch exists.
  const earlierPointers = db
    .listPeerComposeOperationsForRevision(draftId, revision)
    .filter((row) => row.operationId !== operation.operationId && row.state === 'failed')
    .filter((row) => row.launchId !== null)
  for (const earlier of earlierPointers) {
    const recordedById = earlier.launchId ? db.readPeerTrialLaunch(earlier.launchId) : null
    if (recordedById) {
      db.consumePeerReviewToken(reviewToken)
      const adopted = db.markPeerComposeOperationCompleted(operation.operationId, {
        launchId: recordedById.launchId,
        planSha256: recordedById.planSha256,
        trialDir: prepared.prepared.workingDir,
        archiveRoot: prepared.prepared.archiveRoot,
        snapshotSha256: db.readPeerLaunchSnapshot(draftId, revision)?.snapshotSha256 ?? '',
        result: {
          schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
          launchId: recordedById.launchId,
          planSha256: recordedById.planSha256,
          adoptedFrom: 'peer_trial_launches',
          launchState: recordedById.state,
          receipt: launchReceiptFields({
            plan: prepared.prepared.plan,
            resolution: prepared.prepared.resolution,
            acceptedAt: new Date(now).toISOString()
          })
        }
      })
      return operationResult(
        adopted,
        `An earlier attempt had recorded launch ${recordedById.launchId} (state ${recordedById.state}). It was verified against the host's launch row and adopted; no second trial was started.`,
        'launch_recorded'
      )
    }
    return failOperation(
      db,
      operation.operationId,
      [
        {
          code: 'launch_state_unknown',
          field: 'operationId',
          message: `An earlier attempt recorded launch ${earlier.launchId}, but this host has no such launch row. Whether that trial exists is unknown, so this confirmation starts nothing.`
        }
      ],
      'no_launch_recorded'
    )
  }
  const earlierSnapshot = db.readPeerLaunchSnapshot(draftId, revision)
  if (earlierSnapshot) {
    // A snapshot without a launch is the ambiguous case: an earlier attempt prepared and started
    // calling the bridge, and its outcome is not bound to a launch row. Do not guess either way.
    return failOperation(
      db,
      operation.operationId,
      [
        {
          code: 'launch_state_unknown',
          field: 'operationId',
          message:
            'A previous attempt froze a snapshot for this revision but the host has no launch record for that plan. Whether a trial exists is unknown, so this confirmation starts nothing: check the host, then start a new trial if needed.'
        }
      ],
      'no_launch_recorded'
    )
  }
  const snapshotSha256 = snapshotDigestOf(prepared.prepared)
  db.writePeerLaunchSnapshot({
    draftId,
    revision,
    snapshot: {
      schemaVersion: 1,
      kind: 'peer_launch_snapshot',
      resolution: prepared.prepared.resolution,
      plan: prepared.prepared.plan,
      planSha256: prepared.prepared.planSha256,
      idempotencyKey: prepared.prepared.idempotencyKey,
      policy: { policyId: loaded.policy.policyId, digest: loaded.digest },
      reviewTokenSha256: tokenRow.snapshotSha256,
      confirmedAt: new Date(now).toISOString()
    },
    snapshotSha256
  })
  // The bridge refuses a working directory that does not exist, and a review deliberately creates
  // none. So the directory is prepared here — after the operation record and the snapshot — and its
  // real path is checked again against the approved workspace root, because a symlink placed between
  // review and confirm would otherwise redirect the write.
  const preparedDirectory =
    (seams.ensureDirectory ?? ensurePeerComposeTrialDirectory)({
      workingDir: prepared.prepared.workingDir,
      workspaceRoot: prepared.prepared.resolution.directories.workspaceRoot
    })
  if (!preparedDirectory.ok) {
    return failOperation(db, operation.operationId, [
      {
        code:
          preparedDirectory.reason === 'outside_workspace_root'
            ? 'workspace_root_outside_policy'
            : 'compose_failed',
        field: 'workingDir',
        message:
          preparedDirectory.reason === 'outside_workspace_root'
            ? 'The trial directory resolved outside the host-approved workspace root, so nothing was created or started.'
            : 'The trial directory could not be created on this host, so nothing was started.',
        detail: { reason: preparedDirectory.reason }
      }
    ])
  }
  const launch = seams.launch ?? ((launchParams, launchCtx) => runPeerLaunch(launchParams, launchCtx))
  try {
    const result = await launch(
      {
        schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
        plan: prepared.prepared.plan,
        planSha256: prepared.prepared.planSha256,
        workingDir: prepared.prepared.workingDir,
        archiveDir: prepared.prepared.archiveRoot,
        authorization: { refs: prepared.prepared.schedulerRefs },
        idempotencyKey: prepared.prepared.idempotencyKey
      },
      ctx
    )
    db.consumePeerReviewToken(reviewToken)
    const completed = db.markPeerComposeOperationCompleted(operation.operationId, {
      launchId: result.launchId,
      planSha256: result.planSha256,
      trialDir: prepared.prepared.workingDir,
      archiveRoot: prepared.prepared.archiveRoot,
      snapshotSha256,
      result: {
        ...(result as unknown as Record<string, unknown>),
        receipt: launchReceiptFields({
          plan: prepared.prepared.plan,
          resolution: prepared.prepared.resolution,
          acceptedAt: new Date(now).toISOString()
        })
      }
    })
    return operationResult(completed, completedMessage(completed))
  } catch (error) {
    if (error instanceof OrchestrationError) {
      // A refusal is not proof that nothing exists: the bridge records the launch before it spawns,
      // so a failure after that point leaves a verifiable row. Read it instead of asserting "no
      // trial could run", which would be wrong exactly when the scheduler failed to start.
      const recorded = db.findPeerTrialLaunchByKey(prepared.prepared.idempotencyKey)
      const failed = db.markPeerComposeOperationFailed(operation.operationId, {
        reason: `${error.code}: ${error.message}`,
        gaps: [
          {
            code: recorded ? 'launch_recorded' : 'compose_failed',
            message: recorded
              ? `The native bridge refused with ${error.code}, and it had already recorded launch ${recorded.launchId} (state ${recorded.state}). That recorded state is what to check next; this operation did not start a second trial.`
              : `The native bridge refused with ${error.code} before recording a launch.${
                  nativeIssueSummary(error).length > 0
                    ? ` It named: ${nativeIssueSummary(error).join('; ')}.`
                    : ''
                } A snapshot for this revision may exist; if it does, treat the outcome as unverified rather than as "nothing happened".`,
            detail: {
              nativeCode: error.code,
              recordedLaunchId: recorded?.launchId ?? null,
              recordedLaunchState: recorded?.state ?? null,
              // The bridge names the field it refused; carrying it through makes the panel
              // actionable instead of repeating a code the user cannot act on.
              nativeIssues: nativeIssueSummary(error)
            }
          }
        ]
      })
      return operationResult(
        failed,
        recorded
          ? `The bridge refused (${error.code}) after recording launch ${recorded.launchId}; check that launch rather than assuming nothing started.`
          : `The bridge refused (${error.code}) before recording a launch.`,
        recorded ? 'launch_recorded' : 'no_launch_recorded'
      )
    }
    throw error
  }
}

export async function runPeerComposeResult(
  params: unknown,
  ctx: RpcContext
): Promise<unknown> {
  const envelope = assertPeerEnvelope(params, RESULT_KEYS)
  const operationId = requireString(envelope.operationId, 'operationId')
  const operation = ctx.runtime.getOrchestrationDb().readPeerComposeOperation(operationId)
  if (!operation) {
    peerComposeRefusal(
      'peer_compose_operation_not_found',
      `No operation ${operationId} was recorded on this host; an unknown operation is not a failed launch.`,
      { operationId }
    )
  }
  return operationResult(operation, replayMessage(operation))
}

function resolveDeps(ctx: RpcContext, seams: PeerComposeSeams, now: number): PeerComposeResolveDeps {
  if (seams.deps) {
    return seams.deps(ctx)
  }
  const readFile = seams.readFile ?? ((path: string) => readFileUtf8(path))
  return defaultPeerComposeDeps({
    db: ctx.runtime.getOrchestrationDb(),
    now: () => now,
    readFile,
    // Issue #188: an omitted `repos[].repoPath` / `workspaceRoot` is derived from the host's own
    // repo registry and worktree placement, never from the policy file's neighbours or the cwd.
    hostRepoFacts: (repoId) => ctx.runtime.getHostRepoFacts(repoId)
  })
}

function readFileUtf8(path: string): string {
  return readFileSync(path, 'utf8')
}

function blockedReview(
  draftId: string,
  revision: number,
  gaps: PeerComposeGap[],
  body: PeerComposeDraftBody,
  taskSha256: string
): unknown {
  return {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    outcome: 'blocked',
    draftId,
    revision,
    gaps,
    requestSummary: [
      `Peer launch request (draft ${draftId} revision ${revision})`,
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
}

function failOperation(
  db: OrchestrationDb,
  operationId: string,
  gaps: PeerComposeGap[],
  verification: PeerComposeVerification = 'not_checked'
): unknown {
  const first = gaps[0]
  const failed = db.markPeerComposeOperationFailed(operationId, {
    reason: first ? `${first.code}: ${first.message}` : 'compose_failed',
    gaps
  })
  return operationResult(
    failed,
    'This confirmation did not start a trial; the gap states what the host proved and what it did not.',
    verification
  )
}

/**
 * Resolve a `pending` attempt for the same draft revision.
 *
 * The elapsed time is deliberately not used: a handler awaiting the bridge is not a dead handler,
 * and a takeover on a timer would let the old one keep writing after the new one started. Instead,
 * the only evidence accepted is the bridge's own launch row for this plan's idempotency key — the
 * receipt the frozen bridge already writes before it spawns anything.
 */
async function resolveUnresolvedAttempt(
  db: OrchestrationDb,
  pending: PeerComposeOperationRecord,
  args: {
    draftId: string
    revision: number
    draft: PeerComposeDraftRecord
    seams: PeerComposeSeams
    now: number
    ctx: RpcContext
  }
): Promise<unknown> {
  const loaded = loadPeerComposeHostPolicy({ env: args.seams.env, readFile: args.seams.readFile })
  if (!loaded.ok) {
    return operationResult(
      pending,
      'An earlier attempt for this revision is unresolved, and this host cannot currently resolve the draft to check its receipt. Nothing new was started.',
      'not_checked'
    )
  }
  const prepared = await preparePeerCompose({
    draft: { draftId: args.draftId, revision: args.revision },
    body: args.draft.body,
    taskSha256: args.draft.taskSha256,
    policy: loaded.policy,
    policyDigest: loaded.digest,
    scheduler: loaded.scheduler,
    deps: resolveDeps(args.ctx, args.seams, args.now)
  })
  if (!prepared.ok) {
    return operationResult(
      pending,
      'An earlier attempt for this revision is unresolved and the draft no longer resolves, so its receipt cannot be checked. Nothing new was started; fix the gaps, then review again.',
      'not_checked'
    )
  }
  const recorded = db.findPeerTrialLaunchByKey(prepared.prepared.idempotencyKey)
  if (recorded) {
    const completed = db.markPeerComposeOperationCompleted(pending.operationId, {
      launchId: recorded.launchId,
      planSha256: recorded.planSha256,
      trialDir: prepared.prepared.workingDir,
      archiveRoot: prepared.prepared.archiveRoot,
      snapshotSha256:
        db.readPeerLaunchSnapshot(args.draftId, args.revision)?.snapshotSha256 ?? '',
      result: {
        schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
        launchId: recorded.launchId,
        planSha256: recorded.planSha256,
        adoptedFrom: 'peer_trial_launches',
        launchState: recorded.state,
        receipt: launchReceiptFields({
          plan: prepared.prepared.plan,
          resolution: prepared.prepared.resolution,
          acceptedAt: new Date(args.now).toISOString()
        })
      }
    })
    return operationResult(
      completed,
      `That earlier attempt had already recorded launch ${recorded.launchId} (state ${recorded.state}). It was adopted from the host's own record, not started again.`,
      'launch_recorded'
    )
  }
  return operationResult(
    pending,
    'An earlier attempt for this revision is unresolved and the host has no launch record for this plan. Review the draft and confirm with a new operation id: the host will adopt any launch it recorded in the meantime and will refuse if it finds a snapshot without one. This attempt is not taken over on a timer.',
    'no_launch_recorded'
  )
}

function operationResult(
  operation: PeerComposeOperationRecord,
  message: string,
  verification: PeerComposeVerification = 'not_checked'
): unknown {
  return {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    operationId: operation.operationId,
    state: operation.state,
    launch:
      operation.state === 'completed' && operation.launchId && operation.planSha256
        ? {
            launchId: operation.launchId,
            planSha256: operation.planSha256,
            trialDir: operation.trialDir ?? '',
            archiveRoot: operation.archiveRoot ?? '',
            receipt:
              (operation.result?.receipt as PeerComposeLaunchReceipt | undefined) ?? null
          }
        : null,
    snapshotSha256: operation.snapshotSha256,
    gaps: operation.gaps,
    message,
    // What was actually proven about side effects. `not_checked` is honest for a replay whose
    // record was written by an attempt whose receipts this call did not inspect.
    verification
  }
}

function replayMessage(operation: PeerComposeOperationRecord): string {
  if (operation.state === 'pending') {
    return 'This operation is still being started. Query it again instead of confirming a second time.'
  }
  if (operation.state === 'failed') {
    return `This operation failed and keeps its record (${operation.failureReason ?? 'unknown reason'}); retrying the same operation does not start a second trial.`
  }
  return 'This operation already completed; the launch below is the one it started.'
}

/**
 * What the Runs view needs to reopen this trial: the caller's own request at acceptance time.
 * The counts come from the plan the host froze, never from the caller's form fields.
 */
/** The bridge's own field-level refusal reasons, bounded and human-readable. */
function nativeIssueSummary(error: OrchestrationError): string[] {
  const data = error.data
  if (!data || typeof data !== 'object') {
    return []
  }
  const issues = (data as { issues?: unknown }).issues
  if (!Array.isArray(issues)) {
    return []
  }
  return issues
    .slice(0, 6)
    .map((issue) => {
      if (!issue || typeof issue !== 'object') {
        return ''
      }
      const row = issue as { field?: unknown; message?: unknown }
      return `${typeof row.field === 'string' ? row.field : 'plan'}: ${
        typeof row.message === 'string' ? row.message : 'invalid'
      }`
    })
    .filter((line) => line.length > 0)
}

function launchReceiptFields(args: {
  plan: {
    trialId: string
    board: { enabled: boolean }
    evaluator: { adapter: string } | null
    members: unknown[]
  }
  resolution: { population: { runs: number; maxWorkers: number }; preset: { presetId: string } }
  acceptedAt: string
}): PeerComposeLaunchReceipt {
  const peers = args.plan.members.length
  return {
    trialId: args.plan.trialId,
    peers,
    runs: args.resolution.population.runs,
    worktrees: peers,
    workerLimit: args.resolution.population.maxWorkers,
    boardEnabled: args.plan.board.enabled,
    evaluator: args.plan.evaluator?.adapter ?? null,
    acceptedAt: args.acceptedAt,
    presetId: args.resolution.preset.presetId
  }
}

function completedMessage(operation: PeerComposeOperationRecord): string {
  return `Launch ${operation.launchId} accepted for trial directory ${operation.trialDir}. Acceptance is not a running trial: read it with peerStatus.`
}

function snapshotDigestOf(prepared: PeerComposePrepared): string {
  return sha256Text(
    JSON.stringify({
      resolution: prepared.resolution,
      planSha256: prepared.planSha256,
      idempotencyKey: prepared.idempotencyKey
    })
  )
}

/**
 * Five minutes, capped by the task deadline and by every matched grant's deadline: a token must not
 * outlive the authorization it points at. A cap that is already past cannot occur here — review
 * refused that draft — so the minimum is taken over the finite values only.
 */
function reviewExpiry(args: {
  now: number
  deadlineAt: string
  grantExpiries: string[]
}): Date {
  let expires = args.now + PEER_COMPOSE_REVIEW_TTL_MS
  const caps = [Date.parse(args.deadlineAt), ...args.grantExpiries.map((value) => Date.parse(value))]
  for (const cap of caps) {
    if (Number.isFinite(cap) && cap > args.now && cap < expires) {
      expires = cap
    }
  }
  return new Date(expires)
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
    peerComposeRefusal('peer_compose_params_invalid', `${field} must be a non-empty string.`, {
      field
    })
  }
  return value
}

function requireRevision(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1) {
    peerComposeRefusal('peer_compose_params_invalid', 'revision must be a positive integer.', {
      field: 'revision'
    })
  }
  return value as number
}

function controllerLaunchAvailable(): boolean {
  try {
    assertPeerControllerRoleAvailable()
    return true
  } catch {
    return false
  }
}

function controllerLaunchGap(): PeerComposeGap {
  return {
    code: 'capability_missing',
    field: 'controllerLaunch',
    message:
      'This host does not offer the controller launch role (`orchestration.controller-launch.v1`), so a Peer controller could not keep its Run authority across a restart. Compose refuses instead of launching through a path that loses it.'
  }
}

function draftWriteMessage(code: string): string {
  switch (code) {
    case 'peer_compose_draft_revision_conflict':
      return 'Another window saved this draft first. Re-read it and reapply your edit; nothing was overwritten.'
    case 'peer_compose_draft_not_found':
      return 'No draft with this id exists on this execution host.'
    case 'peer_compose_draft_revision_required':
      return 'Updating a draft requires expectedRevision: an update must name the revision it read.'
    default:
      return 'The draft could not be saved.'
  }
}

export const PEER_COMPOSE_METHOD_NAMES = [
  'orchestration.peerComposeOptions',
  'orchestration.peerDraftList',
  'orchestration.peerDraftRead',
  'orchestration.peerDraftSave',
  'orchestration.peerDraftReview',
  'orchestration.peerComposeConfirm',
  'orchestration.peerComposeResult'
] as const

export type PeerComposeMethodName = (typeof PEER_COMPOSE_METHOD_NAMES)[number]

export const PEER_COMPOSE_CAPABILITY = PEER_COMPOSE_RUNTIME_CAPABILITY

export const ORCHESTRATION_PEER_COMPOSE_METHODS = [
  defineMethod({
    name: 'orchestration.peerComposeOptions',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerComposeOptions(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerDraftList',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerDraftList(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerDraftRead',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerDraftRead(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerDraftSave',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerDraftSave(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerDraftReview',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerDraftReview(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerComposeConfirm',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerComposeConfirm(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerComposeResult',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerComposeResult(params, ctx)
  })
]
