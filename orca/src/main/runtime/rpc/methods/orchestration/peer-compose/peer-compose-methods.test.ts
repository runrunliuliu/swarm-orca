import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcContext } from '../../../core'
import { OrchestrationDb } from '../../../../orchestration/db'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { hashCanonical } from '../../../orchestration-mutation-receipt'
import {
  PEER_COMPOSE_HOST_POLICY_ENV,
  PeerComposeDraftBodySchema,
  type PeerComposeDraftBody,
  type PeerComposeGap,
  type PeerComposeHostRepoFacts,
  type PeerComposeReviewResult
} from '../../../../../../shared/peer-compose'
import { peerTrialPromptSha256 } from '../../../../../../shared/peer-trial-plan-hash'
import { peerTrialPlanSha256ForClient } from '../../../../../../shared/peer-trial-canonical'
import type { PeerComposeResolveDeps } from './peer-compose-resolve'
import { scaffoldConsistencyGap } from './peer-compose-resolve'
import {
  runPeerComposeConfirm,
  runPeerComposeOptions,
  runPeerComposeResult,
  runPeerDraftList,
  runPeerDraftRead,
  runPeerDraftReview,
  runPeerDraftSave,
  type PeerComposeSeams
} from './peer-compose-methods'
import { sha256Text } from './peer-compose-policy'

const PROMPT = 'Reduce the p99 latency of the checkout service without changing its API.\n'

type Fixture = {
  root: string
  workspaceRoot: string
  archiveRoot: string
  repoPath: string
  policyPath: string
  schedulerPolicyPath: string
  grantRecordPath: string
  grantRecordSha256: string
  grantId: string
  policy: Record<string, unknown>
  cleanup: () => void
}

function writeJson(path: string, value: unknown): string {
  const content = `${JSON.stringify(value, null, 2)}\n`
  writeFileSync(path, content, { mode: 0o600 })
  return sha256Text(content)
}

function grantRecord(args: {
  grantId: string
  objectiveText: string
  maxWorkers: number
  repoId: string
  deadline?: string
}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'start_grant',
    grantId: args.grantId,
    objectiveText: args.objectiveText,
    objectiveHash: hashCanonical(args.objectiveText),
    taskSource: { path: '/srv/task.json', sha256: 'd'.repeat(64) },
    authorizationRefs: [],
    maxWorkers: args.maxWorkers,
    repos: [{ repoId: args.repoId, worktreeIds: null }],
    writableRoots: ['/srv/worktrees'],
    spend: { kind: 'none' },
    deadline: args.deadline ?? '2999-01-01T00:00:00+00:00',
    mintedAt: new Date().toISOString(),
    executionAuthorized: false
  }
}

function preset(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    presetId: 'kernel-default',
    label: 'Kernel default',
    runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.4', effort: 'high' },
    peers: { max: 4, suggested: 2 },
    boardSuggested: true,
    durationMinutes: { suggested: 60, max: 240 },
    limits: {
      controllerLimit: 2,
      launchSkewMs: 30_000,
      startupTimeoutMs: 120_000,
      stopGraceMs: 30_000,
      evaluatorDrainMs: 60_000
    },
    budget: { maxSubmissions: 12, maxCostUnits: null },
    evaluator: null,
    selection: { direction: 'maximize', tieBreak: ['earliestAccepted', 'candidateSha256'] },
    ...overrides
  }
}

async function waitForPendingOperation(db: OrchestrationDb, operationId: string): Promise<void> {
  await vi.waitFor(() => {
    expect(db.readPeerComposeOperation(operationId)?.state).toBe('pending')
  })
}

function fixture(options: { inputSchema?: number; scaffold?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'orca-peer-compose-'))
  const workspaceRoot = join(root, 'workspace')
  const archiveRoot = join(root, 'archive')
  const repoPath = join(root, 'repo')
  for (const path of [workspaceRoot, archiveRoot, repoPath]) {
    mkdirSync(path, { recursive: true })
  }
  const schedulerPolicyPath = join(root, 'scheduler-policy.json')
  const bearerFile = join(root, 'bearer')
  writeFileSync(bearerFile, 'not-a-secret\n', { mode: 0o600 })
  const schedulerPolicySha = writeJson(schedulerPolicyPath, {
    schemaVersion: 1,
    peerTrialScheduler: {
      command: process.execPath,
      args: [],
      inputSchema: options.inputSchema ?? 2
    },
    controlPlane: { url: 'http://127.0.0.1:9', bearerFile }
  })
  const grantId = '6f0a4e2c-2c4b-4a1f-9d3c-1b2a3c4d5e6f'
  const grantRecordPath = join(root, 'grant-record.json')
  const grantRecordSha256 = writeJson(
    grantRecordPath,
    grantRecord({ grantId, objectiveText: PROMPT, maxWorkers: 4, repoId: 'repo-a' })
  )
  const policy: Record<string, unknown> = {
    schemaVersion: 1,
    policyId: 'host-a',
    archiveRoot,
    schedulerPolicies: [{ path: schedulerPolicyPath, sha256: schedulerPolicySha }],
    repos: [
      {
        repoId: 'repo-a',
        repoPath,
        workspaceRoot,
        scaffoldSha: (options.scaffold ?? true) ? 'b'.repeat(40) : null
      }
    ],
    presets: [preset()],
    approvedGrants: [{ grantId, record: { path: grantRecordPath, sha256: grantRecordSha256 } }]
  }
  const policyPath = join(root, 'peer-compose-policy.json')
  writeJson(policyPath, policy)
  return {
    root,
    workspaceRoot,
    archiveRoot,
    repoPath,
    policyPath,
    schedulerPolicyPath,
    grantRecordPath,
    grantRecordSha256,
    grantId,
    policy,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

function deps(_fx: Fixture, overrides: Partial<PeerComposeResolveDeps> = {}): PeerComposeResolveDeps {
  return {
    now: () => Date.now(),
    readFile: (path) => readFileSync(path, 'utf8'),
    // Default: this host's registry has no answer. Every existing case keeps exactly the behaviour
    // it had before issue #188, because a four-field policy never consults the registry for a value
    // it already has, and a derivation is only ever attempted for an omitted one.
    hostRepoFacts: async () => null,
    fs: {
      realpath: (path) => realpathSync(path),
      exists: (path) => existsSync(path),
      isDirectory: (path) => {
        try {
          return statSync(path).isDirectory()
        } catch {
          return false
        }
      },
      isWritable: () => true
    },
    resolveBaseSha: async () => 'e'.repeat(40),
    scaffoldReachable: async () => true,
    grantState: () => ({
      exists: true,
      revoked: false,
      boundRunId: null,
      expiresAt: '2999-01-01T00:00:00+00:00',
      maxWorkers: 4,
      repoScopes: { 'repo-a': null }
    }),
    ...overrides
  }
}

function draft(overrides: Partial<PeerComposeDraftBody> = {}): PeerComposeDraftBody {
  return {
    presetId: 'kernel-default',
    repoId: 'repo-a',
    baseRef: 'main',
    prompt: PROMPT,
    boardEnabled: true,
    peers: 2,
    maxWorkers: 2,
    durationMinutes: 60,
    deadlineAt: new Date(Date.now() + 8 * 3_600_000).toISOString(),
    budgetMaxSubmissions: 6,
    taskRecordId: null,
    ...overrides
  }
}

describe('peer compose', () => {
  let fx: Fixture
  let db: OrchestrationDb
  let launches: Record<string, unknown>[]
  let seams: PeerComposeSeams
  let ctx: RpcContext

  beforeEach(() => {
    fx = fixture()
    db = new OrchestrationDb(':memory:')
    launches = []
    ctx = {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: these handlers read only the orchestration database from the runtime.
      runtime: { getOrchestrationDb: () => db }
    } as unknown as RpcContext
    seams = {
      env: { [PEER_COMPOSE_HOST_POLICY_ENV]: fx.policyPath },
      readFile: (path) => readFileSync(path, 'utf8'),
      deps: () => deps(fx),
      launch: async (params: unknown) => {
        launches.push(params as Record<string, unknown>)
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture returns the frozen bridge's success shape.
        return {
          schemaVersion: 1,
          launchId: 'peertrial_abc123',
          state: 'accepted',
          planSha256: (params as { planSha256: string }).planSha256,
          resolved: {
            peers: 2,
            runs: 1,
            worktrees: 2,
            workerLimit: 2,
            controllerLimit: 2,
            controllerCapacity: 1
          },
          launchReceipt: {
            schemaVersion: 1,
            launchId: 'peertrial_abc123',
            planSha256: (params as { planSha256: string }).planSha256,
            recordedAt: new Date().toISOString(),
            authorization: { refs: [] },
            supervision: { kind: 'process-group' }
          },
          effectsApplied: true
        } as unknown as Awaited<ReturnType<NonNullable<PeerComposeSeams['launch']>>>
      }
    }
  })

  afterEach(() => {
    db.close()
    fx.cleanup()
  })

  async function save(body: PeerComposeDraftBody = draft()): Promise<{ draftId: string; revision: number }> {
    const result = (await runPeerDraftSave(
      { schemaVersion: 1, draftId: null, expectedRevision: null, draft: body },
      ctx,
      seams
    )) as { draft: { draftId: string; revision: number } }
    return { draftId: result.draft.draftId, revision: result.draft.revision }
  }

  function gapsOf(result: { gaps?: PeerComposeGap[] } | PeerComposeReviewResult): string[] {
    const gaps = 'gaps' in result ? (result.gaps ?? []) : []
    return gaps.map((gap) => gap.code)
  }

  async function refusalCode(run: () => Promise<unknown>): Promise<string> {
    try {
      await run()
    } catch (error) {
      if (error instanceof OrchestrationError) {
        return error.code
      }
      throw error
    }
    throw new Error('expected a refusal')
  }

  it('reports an unconfigured host as a named gap instead of an empty policy', async () => {
    const result = (await runPeerComposeOptions({ schemaVersion: 1 }, ctx, {
      env: {}
    })) as { policy: unknown; gaps: PeerComposeGap[] }
    expect(result.policy).toBeNull()
    expect(gapsOf(result)).toContain('policy_unconfigured')
  })

  it('reads the host policy summary with the handoff capability it actually has', async () => {
    const result = (await runPeerComposeOptions({ schemaVersion: 1 }, ctx, seams)) as {
      policy: { policyId: string; schedulerInputSchema: number; presets: { presetId: string }[] }
      capabilities: { schedulerHandoff: boolean }
    }
    expect(result.policy.policyId).toBe('host-a')
    expect(result.policy.schedulerInputSchema).toBe(2)
    expect(result.capabilities.schedulerHandoff).toBe(true)
    expect(result.policy.presets.map((entry) => entry.presetId)).toEqual(['kernel-default'])
  })

  it('refuses a host whose scheduler still speaks inputSchema 1 instead of degrading', async () => {
    const legacy = fixture({ inputSchema: 1 })
    try {
      const legacySeams: PeerComposeSeams = {
        ...seams,
        env: { [PEER_COMPOSE_HOST_POLICY_ENV]: legacy.policyPath },
        deps: () => deps(legacy)
      }
      const saved = await save()
      const review = (await runPeerDraftReview(
        { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
        ctx,
        legacySeams
      )) as PeerComposeReviewResult
      expect(review.outcome).toBe('blocked')
      expect(gapsOf(review)).toContain('scheduler_handoff_unsupported')
    } finally {
      legacy.cleanup()
    }
  })

  it('bumps a draft revision only for the revision the caller read', async () => {
    const first = await save()
    const second = (await runPeerDraftSave(
      {
        schemaVersion: 1,
        draftId: first.draftId,
        expectedRevision: first.revision,
        draft: draft({ peers: 3, maxWorkers: 3 })
      },
      ctx,
      seams
    )) as { draft: { revision: number } }
    expect(second.draft.revision).toBe(2)
    expect(
      await refusalCode(() =>
        runPeerDraftSave(
          {
            schemaVersion: 1,
            draftId: first.draftId,
            expectedRevision: 1,
            draft: draft({ prompt: 'another task' })
          },
          ctx,
          seams
        )
      )
    ).toBe('peer_compose_draft_revision_conflict')
  })

  it('lists and reads the drafts this host holds, so a saved one can be reopened', async () => {
    const first = await save()
    const second = await save(draft({ prompt: 'Second approved task.\n' }))

    const listed = (await runPeerDraftList({ schemaVersion: 1 }, ctx)) as {
      drafts: { draftId: string; revision: number; promptExcerpt: string; presetId: string }[]
    }
    expect(listed.drafts.map((entry) => entry.draftId).sort()).toEqual(
      [first.draftId, second.draftId].sort()
    )
    expect(listed.drafts[0]?.revision).toBe(1)
    expect(listed.drafts[0]?.presetId).toBe('kernel-default')

    const read = (await runPeerDraftRead(
      { schemaVersion: 1, draftId: first.draftId },
      ctx
    )) as { draft: { draftId: string; revision: number; body: { prompt: string } } }
    expect(read.draft.draftId).toBe(first.draftId)
    expect(read.draft.body.prompt).toBe(draft().prompt)
  })

  it('refuses to read a draft this host does not hold', async () => {
    expect(
      await refusalCode(() =>
        runPeerDraftRead({ schemaVersion: 1, draftId: 'peerdraft_missing' }, ctx)
      )
    ).toBe('peer_compose_draft_not_found')
  })

  it('reviews into a directory under the policy workspace root, with no side effect', async () => {
    const saved = await save()
    const review = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    expect(review.outcome).toBe('reviewed')
    if (review.outcome !== 'reviewed') {
      return
    }
    expect(review.review.directories.trialDir.startsWith(fx.workspaceRoot)).toBe(true)
    expect(review.review.directories.trialDir).toContain(
      join('.orca', 'peer', saved.draftId)
    )
    expect(review.review.directories.archiveRoot).toBe(fx.archiveRoot)
    expect(review.review.grants).toEqual([
      {
        grantId: fx.grantId,
        recordPath: fx.grantRecordPath,
        recordSha256: fx.grantRecordSha256,
        scope: 'team'
      }
    ])
    expect(review.review.population.runs).toBe(1)
    expect(review.expiresAt > new Date().toISOString()).toBe(true)
    // Review created no directory and no launch.
    expect(launches).toHaveLength(0)
    expect(() => readFileSync(review.review.directories.trialDir)).toThrow()
  })

  it('blocks with the specific missing piece and a copyable request summary', async () => {
    const saved = await save(draft({ prompt: 'A task nobody approved.\n' }))
    const review = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { requestSummary: string }
    expect(review.outcome).toBe('blocked')
    expect(gapsOf(review)).toContain('grant_missing')
    expect(review.requestSummary).toContain(peerTrialPromptSha256('A task nobody approved.\n'))
    expect(review.requestSummary).toContain('It is not an approval')
  })

  it('refuses to guess a scaffold SHA', async () => {
    const unscaffolded = fixture({ scaffold: false })
    try {
      const saved = await save()
      const review = (await runPeerDraftReview(
        { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
        ctx,
        { ...seams, env: { [PEER_COMPOSE_HOST_POLICY_ENV]: unscaffolded.policyPath }, deps: () => deps(unscaffolded) }
      )) as PeerComposeReviewResult
      expect(gapsOf(review)).toContain('scaffold_missing')
    } finally {
      unscaffolded.cleanup()
    }
  })

  // ── issue #190: a repo registers several prepared starting commits ─────────────────────────────

  /** Rewrite the fixture policy with the new multi-candidate spelling for repo-a. */
  function scaffoldPolicy(
    scaffolds: Record<string, unknown>[],
    extra: Record<string, unknown> = {}
  ): void {
    writeJson(fx.policyPath, {
      ...fx.policy,
      repos: [
        { repoId: 'repo-a', repoPath: fx.repoPath, workspaceRoot: fx.workspaceRoot, scaffolds, ...extra }
      ]
    })
  }

  async function reviewWith(
    body: PeerComposeDraftBody,
    reviewSeams: PeerComposeSeams = seams
  ): Promise<{ saved: { draftId: string; revision: number }; review: PeerComposeReviewResult & { reviewToken: string } }> {
    const saved = await save(body)
    const review = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      reviewSeams
    )) as PeerComposeReviewResult & { reviewToken: string }
    return { saved, review }
  }

  it('takes the registered default when the draft names no scaffold, and freezes its provenance', async () => {
    scaffoldPolicy([
      {
        scaffoldId: 's-clean-2026-11',
        label: 'clean · 2026-11',
        sha: 'c'.repeat(40),
        sourceBaseSha: 'd'.repeat(40)
      },
      {
        scaffoldId: 's-clean-2026-12',
        label: 'clean · 2026-12',
        sha: 'b'.repeat(40),
        sourceBaseSha: 'e'.repeat(40),
        default: true
      }
    ])
    const { saved, review } = await reviewWith(draft())
    expect(review.outcome).toBe('reviewed')
    if (review.outcome !== 'reviewed') {
      return
    }
    expect(review.review.scaffold).toEqual({
      scaffoldId: 's-clean-2026-12',
      sha: 'b'.repeat(40),
      sourceBaseSha: 'e'.repeat(40),
      source: 'host_policy'
    })
    await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: review.reviewToken,
        operationId: 'op-default-scaffold'
      },
      ctx,
      seams
    )
    // The plan keeps the frozen single-SHA shape: the id and provenance are review evidence, not
    // additional plan inputs.
    const plan = launches[0]?.plan as {
      baseline: { scaffoldSha: string }
      members: Record<string, unknown>[]
    }
    expect(plan.baseline.scaffoldSha).toBe('b'.repeat(40))
    expect(Object.keys(plan.baseline).sort()).toEqual(['baseSha', 'repo', 'scaffoldSha'])
    // One trial, one scaffold: no member can carry its own choice.
    for (const member of plan.members) {
      expect(member).not.toHaveProperty('scaffoldSha')
      expect(member).not.toHaveProperty('scaffoldId')
    }
    const snapshot = frozenSnapshot(saved.draftId, saved.revision) as unknown as {
      resolution: { scaffold: { scaffoldId: string; sha: string; sourceBaseSha?: string } }
    }
    expect(snapshot.resolution.scaffold).toEqual({
      scaffoldId: 's-clean-2026-12',
      sha: 'b'.repeat(40),
      sourceBaseSha: 'e'.repeat(40),
      source: 'host_policy'
    })
  })

  it('refuses a scaffoldId the repo does not register, distinctly from having none', async () => {
    scaffoldPolicy([
      { scaffoldId: 's-clean', label: 'clean', sha: 'b'.repeat(40), default: true }
    ])
    const { review } = await reviewWith(draft({ scaffoldId: 's-missing' }))
    expect(review.outcome).toBe('blocked')
    const gaps = (review as { gaps: PeerComposeGap[] }).gaps
    expect(gaps.map((gap) => gap.code)).toContain('scaffold_unknown')
    expect(gaps.map((gap) => gap.code)).not.toContain('scaffold_missing')
    const gap = gaps.find((entry) => entry.code === 'scaffold_unknown')
    expect(gap?.detail?.scaffoldId).toBe('s-missing')
    expect(gap?.detail?.available).toEqual(['s-clean'])
    expect(launches).toHaveLength(0)
  })

  it('refuses a registered scaffold whose commit is not reachable, by name', async () => {
    scaffoldPolicy([
      { scaffoldId: 's-dangling', label: 'dangling', sha: 'b'.repeat(40), default: true }
    ])
    const { review } = await reviewWith(draft(), {
      ...seams,
      deps: () =>
        deps(fx, {
          scaffoldReachable: async (_repoPath, sha) => sha !== 'b'.repeat(40)
        })
    })
    expect(review.outcome).toBe('blocked')
    const gap = (review as { gaps: PeerComposeGap[] }).gaps.find(
      (entry) => entry.code === 'scaffold_unreachable'
    )
    expect(gap?.detail).toMatchObject({ scaffoldId: 's-dangling', sha: 'b'.repeat(40) })
    expect(launches).toHaveLength(0)
  })

  it('changes planSha256, trialKey and the directory when the draft switches scaffold', async () => {
    scaffoldPolicy([
      { scaffoldId: 's-a', label: 'A', sha: 'b'.repeat(40), default: true },
      { scaffoldId: 's-b', label: 'B', sha: 'c'.repeat(40) }
    ])
    const first = await reviewWith(draft())
    if (first.review.outcome !== 'reviewed') {
      throw new Error('expected the first review to resolve')
    }
    await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: first.saved.draftId,
        revision: first.saved.revision,
        reviewToken: first.review.reviewToken,
        operationId: 'op-scaffold-a'
      },
      ctx,
      seams
    )
    // Switching the choice is a draft edit, so it bumps the revision: the same trial key must not
    // be reused for a population that starts from a different commit.
    const bumped = (await runPeerDraftSave(
      {
        schemaVersion: 1,
        draftId: first.saved.draftId,
        expectedRevision: first.saved.revision,
        draft: draft({ scaffoldId: 's-b' })
      },
      ctx,
      seams
    )) as { draft: { revision: number } }
    const secondReview = (await runPeerDraftReview(
      {
        schemaVersion: 1,
        draftId: first.saved.draftId,
        revision: bumped.draft.revision
      },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (secondReview.outcome !== 'reviewed') {
      throw new Error('expected the second review to resolve')
    }
    await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: first.saved.draftId,
        revision: bumped.draft.revision,
        reviewToken: secondReview.reviewToken,
        operationId: 'op-scaffold-b'
      },
      ctx,
      seams
    )
    const firstPlan = launches[0] as { plan: { baseline: { scaffoldSha: string } }; planSha256: string }
    const secondPlan = launches[1] as { plan: { baseline: { scaffoldSha: string } }; planSha256: string }
    expect(firstPlan.plan.baseline.scaffoldSha).toBe('b'.repeat(40))
    expect(secondPlan.plan.baseline.scaffoldSha).toBe('c'.repeat(40))
    expect(firstPlan.planSha256).not.toBe(secondPlan.planSha256)
    // The old directory is not reused: a different revision derives a different trial key.
    expect(first.review.review.directories.trialDir).not.toBe(
      secondReview.review.directories.trialDir
    )
    expect(existsSync(first.review.review.directories.trialDir)).toBe(true)
    expect(existsSync(secondReview.review.directories.trialDir)).toBe(true)
  })

  it('refuses a member-level scaffold instead of letting peers start from different commits', () => {
    const member = { memberId: 'peer-1', group: 'team', order: 0, grantRef: { path: '/g', sha256: 'a'.repeat(64) } }
    expect(scaffoldConsistencyGap([member], 'b'.repeat(40))).toBeNull()
    const gap = scaffoldConsistencyGap(
      [{ ...member, scaffoldSha: 'c'.repeat(40) } as typeof member],
      'b'.repeat(40)
    )
    expect(gap?.code).toBe('scaffold_inconsistent')
    expect(gap?.detail?.members).toBe(1)
  })

  it('keeps a legacy single scaffoldSha resolving as one default candidate', async () => {
    // The pre-#190 spelling is not a different feature: a draft that names nothing gets the one
    // approved commit, and the review records the synthesized id so the vocabulary is uniform.
    const { review } = await reviewWith(draft())
    expect(review.outcome).toBe('reviewed')
    if (review.outcome !== 'reviewed') {
      return
    }
    expect(review.review.scaffold).toEqual({
      scaffoldId: 'default',
      sha: 'b'.repeat(40),
      source: 'host_policy'
    })
  })

  it('refuses an archive root that does not exist rather than falling back', async () => {
    rmSync(fx.archiveRoot, { recursive: true, force: true })
    const saved = await save()
    const review = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult
    expect(gapsOf(review)).toContain('archive_unconfigured')
  })

  it('refuses a trial directory that escapes the workspace root through a symlink', async () => {
    const saved = await save()
    mkdirSync(join(fx.workspaceRoot, '.orca', 'peer'), { recursive: true })
    // The escape has to be a *live* symlink: a dangling one would be resolved by its existing
    // parent, which is the honest behaviour — a path that cannot exist yet names its ancestor.
    mkdirSync(join(fx.root, 'outside'), { recursive: true })
    symlinkSync(join(fx.root, 'outside'), join(fx.workspaceRoot, '.orca', 'peer', saved.draftId))
    const review = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult
    expect(gapsOf(review)).toContain('workspace_root_outside_policy')
  })

  it('refuses an archive root that contains the working directory', async () => {
    writeJson(fx.policyPath, { ...fx.policy, archiveRoot: fx.workspaceRoot })
    const saved = await save()
    const review = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult
    expect(gapsOf(review)).toContain('archive_overlaps_working_dir')
  })

  it('confirms once: a repeated operation and a second operation both replay the first', async () => {
    const saved = await save()
    const review = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (review.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    const confirmed = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: review.reviewToken,
        operationId: 'op-alpha'
      },
      ctx,
      seams
    )) as { state: string; launch: { launchId: string } | null }
    expect(confirmed.state).toBe('completed')
    expect(launches).toHaveLength(1)
    const plan = launches[0]?.plan as { baseline: { baseSha: string }; members: unknown[] }
    expect(plan.baseline.baseSha).toBe('e'.repeat(40))
    expect(plan.members).toHaveLength(2)

    // The acceptance record the Runs view reopens is stored with the operation, so a replay of
    // `peerComposeResult` still names the trial's counts.
    const looked = (await runPeerComposeResult(
      { schemaVersion: 1, operationId: 'op-alpha' },
      ctx
    )) as { launch: { receipt: { trialId: string; peers: number; presetId: string } | null } | null }
    expect(looked.launch?.receipt?.trialId.length).toBeGreaterThan(0)
    expect(looked.launch?.receipt?.peers).toBe(2)
    expect(looked.launch?.receipt?.presetId).toBe('kernel-default')

    const replay = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: review.reviewToken,
        operationId: 'op-alpha'
      },
      ctx,
      seams
    )) as { state: string }
    expect(replay.state).toBe('completed')

    const secondWindow = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: review.reviewToken,
        operationId: 'op-beta'
      },
      ctx,
      seams
    )) as { state: string; operationId: string }
    expect(secondWindow.state).toBe('completed')
    expect(secondWindow.operationId).toBe('op-alpha')
    expect(launches).toHaveLength(1)
  })

  it('binds the submission to the plan hash the frozen bridge will recompute', async () => {
    const saved = await save()
    const review = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (review.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: review.reviewToken,
        operationId: 'op-hash'
      },
      ctx,
      seams
    )
    const submitted = launches[0] as { plan: unknown; planSha256: string }
    expect(submitted.planSha256).toBe(peerTrialPlanSha256ForClient(submitted.plan))
  })

  it('refuses an expired review without starting anything, and allows a new review', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    const later = Date.now() + 6 * 60_000
    const expired = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-late'
      },
      ctx,
      { ...seams, now: () => later }
    )) as { state: string; gaps: PeerComposeGap[] }
    expect(expired.state).toBe('failed')
    expect(gapsOf(expired)).toContain('review_token_expired')
    expect(launches).toHaveLength(0)
    // A new review is a normal action, and it binds a *new* token; the old one is not extended.
    const again = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    expect(again.outcome).toBe('reviewed')
    expect(again.reviewToken).not.toBe(reviewed.reviewToken)
  })

  it('refuses a confirm whose resolution moved after the review instead of applying it', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    const movedArchive = join(fx.root, 'archive-moved')
    mkdirSync(movedArchive)
    writeJson(fx.policyPath, { ...fx.policy, archiveRoot: movedArchive })
    const stale = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-stale'
      },
      ctx,
      seams
    )) as { state: string; gaps: PeerComposeGap[] }
    expect(stale.state).toBe('failed')
    expect(gapsOf(stale)).toContain('review_stale')
    expect(launches).toHaveLength(0)
  })

  it('records a bridge refusal by name and keeps the operation for a later lookup', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    const refused = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-refused'
      },
      ctx,
      {
        ...seams,
        launch: async () => {
          throw new OrchestrationError('peer_controller_unsupported', 'no controller role')
        }
      }
    )) as { state: string; gaps: PeerComposeGap[] }
    expect(refused.state).toBe('failed')
    expect(refused.gaps[0]?.code).toBe('compose_failed')
    const looked = (await runPeerComposeResult({ schemaVersion: 1, operationId: 'op-refused' }, ctx)) as {
      state: string
      message: string
    }
    expect(looked.state).toBe('failed')
    expect(looked.message).toContain('does not start a second trial')
  })

  it('refuses a review token that belongs to another draft revision', async () => {
    const first = await save()
    const second = (await runPeerDraftSave(
      {
        schemaVersion: 1,
        draftId: first.draftId,
        expectedRevision: first.revision,
        draft: draft({ peers: 3, maxWorkers: 3 })
      },
      ctx,
      seams
    )) as { draft: { revision: number } }
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: first.draftId, revision: second.draft.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    const wrong = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: first.draftId,
        revision: second.draft.revision,
        reviewToken: 'peerreview_not_a_real_token',
        operationId: 'op-wrong-token'
      },
      ctx,
      seams
    )) as { state: string; gaps: PeerComposeGap[] }
    expect(wrong.state).toBe('failed')
    expect(gapsOf(wrong)).toContain('review_token_invalid')
  })

  it('keeps snapshots immutable once confirmed', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-snapshot'
      },
      ctx,
      seams
    )
    expect(() =>
      db.db.prepare('UPDATE peer_launch_snapshots SET snapshot_sha256 = ?').run('f'.repeat(64))
    ).toThrow(/peer_launch_snapshot_immutable/)
  })

  it('recovers an expired review with a new review and a new operation, without a second launch', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    const later = Date.now() + 6 * 60_000
    const expired = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-expired-1'
      },
      ctx,
      { ...seams, now: () => later }
    )) as { state: string; operationId: string }
    expect(expired.state).toBe('failed')
    // The same operation id is now a recorded failure, not a retry slot…
    const sameId = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-expired-1'
      },
      ctx,
      seams
    )) as { state: string; message: string }
    expect(sameId.state).toBe('failed')
    expect(sameId.message).toContain('Review the draft again')
    expect(launches).toHaveLength(0)

    // …but a new review is a normal action, and a new review yields a new operation that may run.
    const again = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (again.outcome !== 'reviewed') {
      throw new Error('expected the second review to succeed')
    }
    expect(again.reviewToken).not.toBe(reviewed.reviewToken)
    const recovered = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: again.reviewToken,
        operationId: 'op-expired-2'
      },
      ctx,
      seams
    )) as { state: string }
    expect(recovered.state).toBe('completed')
    expect(launches).toHaveLength(1)
    // The old failed attempt is still readable as audit, with its own identity.
    const audit = (await runPeerComposeResult(
      { schemaVersion: 1, operationId: 'op-expired-1' },
      ctx
    )) as { state: string }
    expect(audit.state).toBe('failed')
  })

  it('refuses one operation id used for another draft or payload', async () => {
    const first = await save()
    const reviewedFirst = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: first.draftId, revision: first.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewedFirst.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: first.draftId,
        revision: first.revision,
        reviewToken: reviewedFirst.reviewToken,
        operationId: 'op-shared'
      },
      ctx,
      seams
    )

    // Same id, a different draft at the same revision: a different request, not a replay.
    // A second task with the same approved objective: the draft identity is what makes it another
    // request, and reusing the first operation id for it must not look like a replay.
    const other = await save()
    const reviewedOther = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: other.draftId, revision: other.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewedOther.outcome !== 'reviewed') {
      throw new Error('expected the second review to succeed')
    }
    expect(
      await refusalCode(() =>
        runPeerComposeConfirm(
          {
            schemaVersion: 1,
            draftId: other.draftId,
            revision: other.revision,
            reviewToken: reviewedOther.reviewToken,
            operationId: 'op-shared'
          },
          ctx,
          seams
        )
      )
    ).toBe('peer_compose_operation_conflict')

    // Same draft, same revision, a different token: the payload differs, so it is not that request.
    expect(
      await refusalCode(() =>
        runPeerComposeConfirm(
          {
            schemaVersion: 1,
            draftId: first.draftId,
            revision: first.revision,
            reviewToken: `${reviewedFirst.reviewToken}-other`,
            operationId: 'op-shared'
          },
          ctx,
          seams
        )
      )
    ).toBe('peer_compose_operation_conflict')
    expect(launches).toHaveLength(1)
  })

  it('does not start a second launch while the same operation is still in flight', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    // A concurrent attempt holds the revision with a fresh `pending` row.
    db.claimPeerComposeOperation({
      operationId: 'op-in-flight',
      draftId: saved.draftId,
      revision: saved.revision,
      payloadSha256: 'a'.repeat(64)
    })
    const second = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-second-window'
      },
      ctx,
      seams
    )) as { state: string; operationId: string; message: string }
    expect(second.state).toBe('pending')
    expect(second.operationId).toBe('op-in-flight')
    expect(second.message).toContain('not taken over on a timer')
    expect(launches).toHaveLength(0)
  })

  it('resolves an unresolved attempt from the bridge record, never from elapsed time', async () => {
    const saved = await save()
    const first = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (first.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    const gate = { release: null as (() => void) | null }
    // A handler that reached the bridge and then hung: the bridge row exists, the operation does
    // not complete. This is the "slow handler", not a dead one.
    seams = {
      ...seams,
      launch: (async (params: unknown) => {
        const request = params as {
          plan: unknown
          planSha256: string
          workingDir: string
          archiveDir: string
          idempotencyKey: string
        }
        db.createPeerTrialLaunch({
          idempotencyKey: request.idempotencyKey,
          planSha256: request.planSha256,
          plan: request.plan as never,
          workingDir: request.workingDir,
          archiveDir: request.archiveDir,
          authorizationRefs: []
        })
        await new Promise<void>((resolve) => {
          gate.release = resolve
        })
        return {
          schemaVersion: 1,
          launchId: 'peertrial_slow001',
          state: 'accepted',
          planSha256: request.planSha256,
          resolved: {
            peers: 2,
            runs: 1,
            worktrees: 2,
            workerLimit: 2,
            controllerLimit: 2,
            controllerCapacity: 1
          },
          launchReceipt: {
            schemaVersion: 1,
            launchId: 'peertrial_slow001',
            planSha256: request.planSha256,
            recordedAt: new Date().toISOString(),
            authorization: { refs: [] },
            supervision: { kind: 'process-group' }
          },
          effectsApplied: true
        } as never
      }) as NonNullable<PeerComposeSeams['launch']>
    }
    const inFlight = runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: first.reviewToken,
        operationId: 'op-slow'
      },
      ctx,
      seams
    )
    await waitForPendingOperation(db, 'op-slow')

    // The second window cannot start a second trial, but it can adopt the bridge's own record.
    const second = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: first.reviewToken,
        operationId: 'op-second-window'
      },
      ctx,
      seams
    )) as { state: string; launch: { launchId: string } | null; verification: string }
    expect(second.state).toBe('completed')
    expect(second.launch?.launchId).toMatch(/^peertrial_/)
    expect(second.verification).toBe('launch_recorded')
    gate.release?.()
    await inFlight
  })

  it('does not treat a pending attempt with no bridge record as dead', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    db.claimPeerComposeOperation({
      operationId: 'op-unresolved',
      draftId: saved.draftId,
      revision: saved.revision,
      payloadSha256: 'a'.repeat(64)
    })
    const second = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-unresolved-second'
      },
      ctx,
      seams
    )) as { state: string; message: string; verification: string }
    expect(second.state).toBe('pending')
    expect(second.verification).toBe('no_launch_recorded')
    expect(second.message).toContain('not taken over on a timer')
    expect(launches).toHaveLength(0)
  })

  it('refuses to launch when a snapshot exists without a launch record', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    // An earlier attempt froze a snapshot and then lost its response before the bridge recorded a
    // launch: the outcome is unknown, so a new confirmation must not start a trial.
    db.writePeerLaunchSnapshot({
      draftId: saved.draftId,
      revision: saved.revision,
      snapshot: { kind: 'peer_launch_snapshot', partial: true },
      snapshotSha256: 'c'.repeat(64)
    })
    const guarded = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-after-snapshot'
      },
      ctx,
      seams
    )) as { state: string; gaps: PeerComposeGap[]; verification: string }
    expect(guarded.state).toBe('failed')
    expect(gapsOf(guarded)).toContain('launch_state_unknown')
    expect(guarded.verification).toBe('no_launch_recorded')
    expect(launches).toHaveLength(0)
  })

  it('reports a bridge refusal that had already recorded a launch as recorded, not as nothing', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    const refused = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-refused-after-record'
      },
      ctx,
      {
        ...seams,
        launch: async (params: unknown) => {
          const request = params as {
            plan: unknown
            planSha256: string
            workingDir: string
            archiveDir: string
            idempotencyKey: string
          }
          db.createPeerTrialLaunch({
            idempotencyKey: request.idempotencyKey,
            planSha256: request.planSha256,
            plan: request.plan as never,
            workingDir: request.workingDir,
            archiveDir: request.archiveDir,
            authorizationRefs: []
          })
          db.markPeerTrialLaunchFailed(
            db.findPeerTrialLaunchByKey(request.idempotencyKey)?.launchId ?? 'missing',
            'scheduler spawn failed'
          )
          throw new OrchestrationError('peer_capability_missing', 'scheduler could not start')
        }
      }
    )) as { state: string; verification: string; message: string; gaps: PeerComposeGap[] }
    expect(refused.state).toBe('failed')
    expect(refused.verification).toBe('launch_recorded')
    expect(gapsOf(refused)).toContain('launch_recorded')
    expect(refused.message).toContain('after recording launch')
  })

  it('reports a refusal before any bridge record as no launch recorded', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    const refused = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-refused-clean'
      },
      ctx,
      {
        ...seams,
        launch: async () => {
          throw new OrchestrationError('peer_plan_invalid', 'plan refused')
        }
      }
    )) as { state: string; verification: string }
    expect(refused.verification).toBe('no_launch_recorded')
  })

  it('writes one snapshot for the same resolution, not one per retry', async () => {
    const saved = await save()
    db.writePeerLaunchSnapshot({
      draftId: saved.draftId,
      revision: saved.revision,
      snapshot: { kind: 'peer_launch_snapshot' },
      snapshotSha256: 'd'.repeat(64)
    })
    db.writePeerLaunchSnapshot({
      draftId: saved.draftId,
      revision: saved.revision,
      snapshot: { kind: 'peer_launch_snapshot' },
      snapshotSha256: 'd'.repeat(64)
    })
    const rows = db.db
      .prepare(
        'SELECT COUNT(*) AS count FROM peer_launch_snapshots WHERE draft_id = ? AND revision = ?'
      )
      .get(saved.draftId, saved.revision) as { count: number }
    expect(rows.count).toBe(1)
  })

  it('fences a revision whose failed attempt already recorded a snapshot or launch', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    db.claimPeerComposeOperation({
      operationId: 'op-partial',
      draftId: saved.draftId,
      revision: saved.revision,
      payloadSha256: 'b'.repeat(64)
    })
    db.db
      .prepare(
        `UPDATE peer_compose_operations
            SET state = 'failed', launch_id = ?, snapshot_sha256 = ?
          WHERE operation_id = ?`
      )
      .run('peertrial_partial', 'c'.repeat(64), 'op-partial')
    const fenced = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-after-partial'
      },
      ctx,
      seams
    )) as { state: string; message: string }
    expect(fenced.state).toBe('failed')
    expect(gapsOf(fenced as unknown as { gaps: PeerComposeGap[] })).toContain('launch_state_unknown')
    expect(launches).toHaveLength(0)
  })

  it('prepares the trial directory at confirm, and only then', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    // A review leaves no directory behind: the bridge requires one to exist, but creating it before
    // the confirmation would be an execution side effect on a read-only screen.
    expect(existsSync(reviewed.review.directories.trialDir)).toBe(false)
    await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-directory'
      },
      ctx,
      seams
    )
    expect(existsSync(reviewed.review.directories.trialDir)).toBe(true)
  })

  it('refuses a trial directory that escapes the workspace root at confirm time', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult & { reviewToken: string }
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    const blocked = (await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: reviewed.reviewToken,
        operationId: 'op-escape'
      },
      ctx,
      {
        ...seams,
        ensureDirectory: () => ({ ok: false, reason: 'outside_workspace_root' })
      }
    )) as { state: string; gaps: PeerComposeGap[] }
    expect(blocked.state).toBe('failed')
    expect(gapsOf(blocked)).toContain('workspace_root_outside_policy')
    expect(launches).toHaveLength(0)
  })

  it('never echoes a grant record path as an archive leaf it did not register', async () => {
    const saved = await save()
    const reviewed = (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      seams
    )) as PeerComposeReviewResult
    if (reviewed.outcome !== 'reviewed') {
      throw new Error('expected a reviewed draft')
    }
    expect(reviewed.review.directories.archiveLeafPattern).toContain('trial-<trialId>-<slug>')
    expect(reviewed.review.directories.archiveLeafPattern.startsWith('/')).toBe(false)
  })

  // ── issue #188: the policy may name only the repo; the host knows the paths ──────────────────

  /**
   * The frozen snapshot body. The store exposes ids and digests (the caller never edits a snapshot),
   * so reading the column directly is how a test can check the evidence a confirm froze.
   */
  function frozenSnapshot(draftId: string, revision: number): {
    resolution: {
      repo: { repoPath: string; repoPathSource: string }
      directories: { workspaceRoot: string; workspaceRootSource: string }
    }
  } {
    const row = db.db
      .prepare(
        `SELECT snapshot_json FROM peer_launch_snapshots
          WHERE draft_id = ? AND revision = ?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get(draftId, revision) as { snapshot_json?: string } | undefined
    if (!row?.snapshot_json) {
      throw new Error('expected a frozen snapshot')
    }
    return JSON.parse(row.snapshot_json) as {
      resolution: {
        repo: { repoPath: string; repoPathSource: string }
        directories: { workspaceRoot: string; workspaceRootSource: string }
      }
    }
  }

  /** A policy that approves the repo by id and leaves both paths to the host. */
  function pathlessPolicy(): Record<string, unknown> {
    return { ...fx.policy, repos: [{ repoId: 'repo-a', scaffoldSha: 'b'.repeat(40) }] }
  }

  function registryFacts(
    overrides: Partial<PeerComposeHostRepoFacts> = {}
  ): PeerComposeHostRepoFacts {
    return {
      repoId: 'repo-a',
      repoPath: fx.repoPath,
      workspaceRoot: fx.workspaceRoot,
      source: 'host_registry',
      ...overrides
    }
  }

  function seamsWithRegistry(facts: PeerComposeHostRepoFacts | null): PeerComposeSeams {
    return { ...seams, deps: () => deps(fx, { hostRepoFacts: async () => facts }) }
  }

  async function reviewSaved(
    saved: { draftId: string; revision: number },
    reviewSeams: PeerComposeSeams
  ): Promise<PeerComposeReviewResult & { reviewToken: string }> {
    return (await runPeerDraftReview(
      { schemaVersion: 1, draftId: saved.draftId, revision: saved.revision },
      ctx,
      reviewSeams
    )) as PeerComposeReviewResult & { reviewToken: string }
  }

  it('derives both paths from the host repo registry when the policy names only the repo', async () => {
    writeJson(fx.policyPath, pathlessPolicy())
    const saved = await save()
    const review = await reviewSaved(saved, seamsWithRegistry(registryFacts()))
    expect(review.outcome).toBe('reviewed')
    if (review.outcome !== 'reviewed') {
      return
    }
    expect(review.review.repo.repoPath).toBe(fx.repoPath)
    expect(review.review.repo.repoPathSource).toBe('host_registry')
    expect(review.review.directories.workspaceRoot).toBe(fx.workspaceRoot)
    expect(review.review.directories.workspaceRootSource).toBe('host_registry')
    expect(review.review.directories.trialDir.startsWith(fx.workspaceRoot)).toBe(true)
    // Derived is stated as derived: a reader must not have to assume where the value came from.
    expect(review.review.notes.some((note) => note.includes('own repo registry'))).toBe(true)

    await runPeerComposeConfirm(
      {
        schemaVersion: 1,
        draftId: saved.draftId,
        revision: saved.revision,
        reviewToken: review.reviewToken,
        operationId: 'op-derived'
      },
      ctx,
      seamsWithRegistry(registryFacts())
    )
    // The launch plan and the frozen snapshot both carry the derived value and its provenance.
    const plan = launches[0]?.plan as { baseline: { repo: string } }
    expect(plan.baseline.repo).toBe(fx.repoPath)
    const snapshot = frozenSnapshot(saved.draftId, saved.revision)
    expect(snapshot.resolution.repo).toMatchObject({
      repoPath: fx.repoPath,
      repoPathSource: 'host_registry'
    })
    expect(snapshot.resolution.directories).toMatchObject({
      workspaceRoot: fx.workspaceRoot,
      workspaceRootSource: 'host_registry'
    })
  })

  it('names the registry gap instead of guessing a path the policy omits', async () => {
    writeJson(fx.policyPath, pathlessPolicy())
    const saved = await save()
    // The default deps answer `null`: this host has no such repo registered.
    const review = await reviewSaved(saved, seams)
    expect(review.outcome).toBe('blocked')
    const gaps = (review as { gaps: PeerComposeGap[] }).gaps
    const gap = gaps.find((entry) => entry.code === 'repo_registry_unavailable')
    expect(gap).toBeDefined()
    expect(gap?.field).toBe('repos')
    expect(gap?.detail?.missing).toEqual(['repoPath', 'workspaceRoot'])
    expect(gap?.message).toContain('repo-a')
    expect(launches).toHaveLength(0)
  })

  it('reports a registry that fails as a named gap, not as an exception', async () => {
    writeJson(fx.policyPath, pathlessPolicy())
    const saved = await save()
    const review = await reviewSaved(saved, {
      ...seams,
      deps: () =>
        deps(fx, {
          hostRepoFacts: async () => {
            throw new Error('registry unavailable')
          }
        })
    })
    expect(review.outcome).toBe('blocked')
    const gap = (review as { gaps: PeerComposeGap[] }).gaps.find(
      (entry) => entry.code === 'repo_registry_unavailable'
    )
    expect(gap?.detail?.registryError).toBe('registry unavailable')
  })

  it('refuses a registry answer about a different repo than the one approved', async () => {
    writeJson(fx.policyPath, pathlessPolicy())
    const saved = await save()
    const review = await reviewSaved(saved, seamsWithRegistry(registryFacts({ repoId: 'repo-b' })))
    expect(review.outcome).toBe('blocked')
    const gap = (review as { gaps: PeerComposeGap[] }).gaps.find(
      (entry) => entry.code === 'repo_registry_unavailable'
    )
    expect(gap?.detail?.reportedRepoId).toBe('repo-b')
  })

  it('refuses a registry answer that is not an absolute path', async () => {
    writeJson(fx.policyPath, pathlessPolicy())
    const saved = await save()
    const review = await reviewSaved(
      saved,
      seamsWithRegistry(registryFacts({ repoPath: 'relative/repo' }))
    )
    expect(review.outcome).toBe('blocked')
    const gap = (review as { gaps: PeerComposeGap[] }).gaps.find(
      (entry) => entry.code === 'repo_registry_unavailable'
    )
    expect(gap?.field).toBe('repos')
    expect(JSON.stringify(gap?.detail)).toContain('relative/repo')
  })

  it('keeps a derived workspace root under the same containment invariant', async () => {
    writeJson(fx.policyPath, pathlessPolicy())
    const saved = await save()
    mkdirSync(join(fx.workspaceRoot, '.orca', 'peer'), { recursive: true })
    mkdirSync(join(fx.root, 'derived-outside'), { recursive: true })
    symlinkSync(
      join(fx.root, 'derived-outside'),
      join(fx.workspaceRoot, '.orca', 'peer', saved.draftId)
    )
    const review = await reviewSaved(saved, seamsWithRegistry(registryFacts()))
    expect(review.outcome).toBe('blocked')
    expect(gapsOf(review)).toContain('workspace_root_outside_policy')
  })

  it('uses the file value and reports where the derived one disagrees', async () => {
    const otherRepo = join(fx.root, 'repo-elsewhere')
    const otherWorkspace = join(fx.root, 'workspace-elsewhere')
    mkdirSync(otherRepo, { recursive: true })
    mkdirSync(otherWorkspace, { recursive: true })
    const saved = await save()
    const review = await reviewSaved(
      saved,
      seamsWithRegistry(
        registryFacts({ repoPath: otherRepo, workspaceRoot: otherWorkspace })
      )
    )
    expect(review.outcome).toBe('reviewed')
    if (review.outcome !== 'reviewed') {
      return
    }
    // The document a deployment wrote wins; the drift is reported, and the review does not block.
    expect(review.review.repo.repoPath).toBe(fx.repoPath)
    expect(review.review.repo.repoPathSource).toBe('policy')
    expect(review.review.directories.workspaceRoot).toBe(fx.workspaceRoot)
    expect(review.review.directories.workspaceRootSource).toBe('policy')
    expect(review.review.notes.some((note) => note.includes(otherRepo))).toBe(true)
    expect(review.review.notes.some((note) => note.includes(otherWorkspace))).toBe(true)
    expect(review.review.notes.every((note) => !note.includes('own repo registry'))).toBe(true)
  })

  it('leaves a four-field policy resolving exactly as before', async () => {
    const saved = await save()
    const withoutRegistry = await reviewSaved(saved, seams)
    // A registry that agrees changes nothing: no extra note, no different source, same resolution.
    const withAgreeingRegistry = await reviewSaved(saved, seamsWithRegistry(registryFacts()))
    expect(withoutRegistry.outcome).toBe('reviewed')
    expect(withAgreeingRegistry.outcome).toBe('reviewed')
    if (withoutRegistry.outcome !== 'reviewed' || withAgreeingRegistry.outcome !== 'reviewed') {
      return
    }
    expect(withAgreeingRegistry.review).toEqual(withoutRegistry.review)
    expect(withoutRegistry.review.repo.repoPathSource).toBe('policy')
    expect(withoutRegistry.review.directories.workspaceRootSource).toBe('policy')
  })
})

describe('peer compose draft body validation', () => {
  it('refuses a draft that carries its own absolute paths or hashes', () => {
    // The schema is strict: the create screen cannot introduce a path, a SHA or a grant the host
    // did not resolve, which is the whole point of moving those out of the task document.
    const withPath = { ...draft(), workingDir: '/tmp/x' }
    expect(PeerComposeDraftBodySchema.safeParse(withPath).success).toBe(false)
    const withSha = { ...draft(), baseSha: 'a'.repeat(40) }
    expect(PeerComposeDraftBodySchema.safeParse(withSha).success).toBe(false)
    expect(PeerComposeDraftBodySchema.safeParse(draft()).success).toBe(true)
  })

  it('accepts an optional scaffoldId, because the approved candidate is chosen per draft', () => {
    expect(PeerComposeDraftBodySchema.safeParse(draft({ scaffoldId: 's-clean' })).success).toBe(
      true
    )
    // Omitted stays legal: the host applies the repo's registered default, which keeps imported
    // pre-#190 drafts resolving instead of forcing them to name a candidate they never knew.
    expect(PeerComposeDraftBodySchema.safeParse(draft()).success).toBe(true)
  })
})

describe('peer compose stable digests', () => {
  it('hashes the prompt in the UTF-8 form the plan pins', () => {
    expect(peerTrialPromptSha256(PROMPT)).toBe(
      createHash('sha256').update(PROMPT, 'utf8').digest('hex')
    )
  })
})
