import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { RpcContext } from '../../../core'
import { defineMethod } from '../../../core'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import type { PeerComposeDraftBody, PeerComposeGap } from '../../../../../../shared/peer-compose'
import {
  PEER_COMPOSE_RUNTIME_CAPABILITY,
  PEER_COMPOSE_REVIEW_TTL_MS,
  PeerComposeDraftBodySchema
} from '../../../../../../shared/peer-compose'
import type { PeerComposeOperationRecord } from '../../../../orchestration/db/peer-compose-store'
import type { OrchestrationDb } from '../../../../orchestration/db'
import { PEER_TRIAL_SCHEMA_VERSION } from '../../../../../../shared/peer-trial'
import { peerTrialPromptSha256 } from '../../../../../../shared/peer-trial-plan-hash'
import { assertPeerEnvelope, parsePeerBody, peerRefusal } from '../peer/peer-refusal'
import { assertPeerControllerRoleAvailable } from '../peer/peer-runtime-support'
import { PeerBridgeRawParams } from '../../../../../../shared/rpc-contract/orchestration-peer-params'
import { runPeerLaunch } from '../peer/peer-launch-method'
import type { PeerComposePrepared, PeerComposeResolveDeps } from './peer-compose-resolve'
import { preparePeerCompose, reviewDigestOf } from './peer-compose-resolve'
import {
  loadPeerComposeHostPolicy,
  peerComposeRefusal,
  schedulerHandoffGap,
  sha256Text
} from './peer-compose-policy'
import { defaultPeerComposeDeps } from './peer-compose-defaults'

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

/** Test seams: the offline suite injects a resolver that never touches a real repository. */
export type PeerComposeSeams = {
  now?: () => number
  readFile?: (path: string) => string
  env?: NodeJS.ProcessEnv
  deps?: (ctx: RpcContext) => PeerComposeResolveDeps
  /** Lets a test stand in for the frozen bridge instead of spawning a scheduler. */
  launch?: (params: unknown, ctx: RpcContext) => Promise<Awaited<ReturnType<typeof runPeerLaunch>>>
}

export async function runPeerComposeOptions(
  params: unknown,
  ctx: RpcContext,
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
      repos: loaded.policy.repos.map((repo) => ({
        repoId: repo.repoId,
        repoPath: repo.repoPath,
        workspaceRoot: repo.workspaceRoot,
        scaffoldConfigured: repo.scaffoldSha !== null
      })),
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
  seams: PeerComposeSeams = {}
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
  if (expectedRevision !== null && (!Number.isInteger(expectedRevision) || expectedRevision < 1)) {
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
    payloadSha256,
    now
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
      return operationResult(
        claim.operation,
        'This confirmation is already in progress. Query the same operation instead of confirming again; nothing was started twice.'
      )
    case 'failed':
      return operationResult(
        claim.operation,
        claim.retryable
          ? 'That attempt failed before it had any effect, so it started nothing. Review the draft again, then confirm with a new operation id; the failed attempt stays on record.'
          : 'That attempt recorded effects (a snapshot or a launch) and cannot be retried blind: whether the trial exists must be established first. Nothing was started again.'
      )
    case 'created':
    case 'takenOver':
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
      result
    })
    return operationResult(completed, completedMessage(completed))
  } catch (error) {
    if (error instanceof OrchestrationError) {
      const failed = db.markPeerComposeOperationFailed(operation.operationId, {
        reason: `${error.code}: ${error.message}`,
        gaps: [{ code: 'compose_failed', message: error.message, detail: { nativeCode: error.code } }]
      })
      return operationResult(failed, 'The launch was refused before any trial could run.')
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
    readFile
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
  gaps: PeerComposeGap[]
): unknown {
  const first = gaps[0]
  const failed = db.markPeerComposeOperationFailed(operationId, {
    reason: first ? `${first.code}: ${first.message}` : 'compose_failed',
    gaps
  })
  return operationResult(failed, 'Nothing was started: the confirmation could not be completed.')
}

function operationResult(operation: PeerComposeOperationRecord, message: string): unknown {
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
            archiveRoot: operation.archiveRoot ?? ''
          }
        : null,
    snapshotSha256: operation.snapshotSha256,
    gaps: operation.gaps,
    message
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
    handler: (params: PeerBridgeRawParams, ctx: RpcContext) => runPeerComposeOptions(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerDraftSave',
    params: PeerBridgeRawParams,
    handler: (params: PeerBridgeRawParams, ctx: RpcContext) => runPeerDraftSave(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerDraftReview',
    params: PeerBridgeRawParams,
    handler: (params: PeerBridgeRawParams, ctx: RpcContext) => runPeerDraftReview(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerComposeConfirm',
    params: PeerBridgeRawParams,
    handler: (params: PeerBridgeRawParams, ctx: RpcContext) => runPeerComposeConfirm(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerComposeResult',
    params: PeerBridgeRawParams,
    handler: (params: PeerBridgeRawParams, ctx: RpcContext) => runPeerComposeResult(params, ctx)
  })
]
