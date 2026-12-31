import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Issue #289: the shared submit path both delivery hosts call. It owns the
// submit-time model revalidation — a model disabled or Reloaded away while
// the panel was open must refuse the launch (`model-unavailable`) instead of
// silently starting another model or falling back to the default.
const mocks = vi.hoisted(() => ({
  validateTaskWorkbenchDeliverModel: vi.fn(),
  launchTaskWorkbenchDeliver: vi.fn(),
  readTaskWorkbenchDeliverArchiveRoot: vi.fn(),
  releaseMentoredMentor: vi.fn()
}))

vi.mock('./task-workbench-deliver-model-read', () => ({
  validateTaskWorkbenchDeliverModel: mocks.validateTaskWorkbenchDeliverModel
}))

vi.mock('@/runtime/runtime-deliver-archive-root-client', () => ({
  readTaskWorkbenchDeliverArchiveRoot: mocks.readTaskWorkbenchDeliverArchiveRoot
}))

vi.mock('./task-workbench-deliver-launch', () => ({
  launchTaskWorkbenchDeliver: mocks.launchTaskWorkbenchDeliver
}))

vi.mock('@/lib/mentor-pair-lifecycle', () => ({
  releaseMentoredMentor: mocks.releaseMentoredMentor
}))

// The delivery gate's runtime probe has its own suite (mentor-pair-recovery);
// these tests cover what submit does once the gate passes.
vi.mock('@/lib/mentor-pair-recovery', () => ({
  recoverMentoredPair: vi.fn(async () => true),
  recoverMentoredPairs: vi.fn(async () => undefined)
}))

import { submitTaskWorkbenchDeliver } from './task-workbench-deliver-submit'
import {
  upsertMentoredPair,
  _resetMentoredPairsForTest,
  type MentoredPairRecord
} from '@/lib/mentor-pair-state'

const BASE = {
  worktreeId: 'repo-1::/work/tree',
  targetBranch: 'main',
  integrationMode: 'pr' as const,
  mergePullRequest: true,
  closeIssue: false,
  archiveAfter: false,
  source: 'task_page' as const
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetMentoredPairsForTest()
  mocks.releaseMentoredMentor.mockResolvedValue({ ok: true })
  mocks.validateTaskWorkbenchDeliverModel.mockResolvedValue(true)
  mocks.readTaskWorkbenchDeliverArchiveRoot.mockResolvedValue(null)
  mocks.launchTaskWorkbenchDeliver.mockReturnValue({
    ok: true,
    tabId: 'tab-1',
    settlement: Promise.resolve({ state: 'submitted' })
  })
})

describe('submitTaskWorkbenchDeliver', () => {
  it('launches with the explicit model when it still validates', async () => {
    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex', model: 'gpt-5.6-sol', modelAgent: 'codex' },
      issueNumber: 412
    })

    expect(result).toEqual({ ok: true })
    expect(mocks.validateTaskWorkbenchDeliverModel).toHaveBeenCalledWith(
      BASE.worktreeId,
      'codex',
      'gpt-5.6-sol'
    )
    expect(mocks.launchTaskWorkbenchDeliver).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreeId: BASE.worktreeId,
        agent: 'codex',
        model: 'gpt-5.6-sol',
        modelAgent: 'codex',
        issueNumber: 412,
        source: 'task_page'
      })
    )
  })

  it('refuses with model-unavailable and never launches a stale pick', async () => {
    mocks.validateTaskWorkbenchDeliverModel.mockResolvedValue(false)

    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex', model: 'gpt-5.6-gone', modelAgent: 'codex' }
    })

    expect(result).toEqual({ ok: false, reason: 'model-unavailable' })
    expect(mocks.launchTaskWorkbenchDeliver).not.toHaveBeenCalled()
  })

  it('skips revalidation for "Agent default" and passes the empty string through', async () => {
    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex', model: '', modelAgent: 'codex' }
    })

    expect(mocks.validateTaskWorkbenchDeliverModel).not.toHaveBeenCalled()
    expect(mocks.launchTaskWorkbenchDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ model: '' })
    )
  })

  it('omits the model key entirely when the field was not offered', async () => {
    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'aider' }
    })

    expect(mocks.validateTaskWorkbenchDeliverModel).not.toHaveBeenCalled()
    const input = mocks.launchTaskWorkbenchDeliver.mock.calls[0][0]
    expect('model' in input).toBe(false)
    expect('modelAgent' in input).toBe(false)
  })

  it('validates against the picked agent when modelAgent is absent', async () => {
    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'devin', model: 'swe-2-flash-medium' }
    })

    expect(mocks.validateTaskWorkbenchDeliverModel).toHaveBeenCalledWith(
      BASE.worktreeId,
      'devin',
      'swe-2-flash-medium'
    )
  })

  it('injects the host-verified archiveRoot into the launch input (issue #328)', async () => {
    mocks.readTaskWorkbenchDeliverArchiveRoot.mockResolvedValue('/archive/root')

    await submitTaskWorkbenchDeliver({ ...BASE, value: { ...BASE, agent: 'codex' } })

    expect(mocks.readTaskWorkbenchDeliverArchiveRoot).toHaveBeenCalledWith(BASE.worktreeId)
    expect(mocks.launchTaskWorkbenchDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ archiveRoot: '/archive/root' })
    )
  })

  it('omits archiveRoot entirely when the host reports none configured', async () => {
    await submitTaskWorkbenchDeliver({ ...BASE, value: { ...BASE, agent: 'codex' } })

    const input = mocks.launchTaskWorkbenchDeliver.mock.calls[0][0]
    expect('archiveRoot' in input).toBe(false)
  })

  // Issue #502: the gate must only refuse while a pair is genuinely
  // 'launching'; a converged 'mentor-failed' record goes through the release
  // path like any other live pair.
  it('refuses delivery while the pair is still launching', async () => {
    upsertMentoredPair(pairRecord({ status: 'launching' }))

    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' }
    })

    expect(result).toEqual({ ok: false, reason: 'mentor-release-failed' })
    expect(mocks.releaseMentoredMentor).not.toHaveBeenCalled()
    expect(mocks.launchTaskWorkbenchDeliver).not.toHaveBeenCalled()
  })

  it('releases a mentor-failed pair and proceeds with delivery', async () => {
    upsertMentoredPair(pairRecord({ status: 'mentor-failed', failure: 'launch-error' }))

    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' }
    })

    expect(result).toEqual({ ok: true })
    expect(mocks.releaseMentoredMentor).toHaveBeenCalledWith(BASE.worktreeId, 'deliver')
    expect(mocks.launchTaskWorkbenchDeliver).toHaveBeenCalled()
  })

  it('refuses delivery when releasing the mentor-failed pair fails', async () => {
    upsertMentoredPair(pairRecord({ status: 'mentor-failed' }))
    mocks.releaseMentoredMentor.mockResolvedValue({ ok: false, reason: 'close-failed' })

    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' }
    })

    expect(result).toEqual({ ok: false, reason: 'mentor-release-failed' })
    expect(mocks.launchTaskWorkbenchDeliver).not.toHaveBeenCalled()
  })

  it('skips auto-release and proceeds with delivery when the pair is already released', async () => {
    upsertMentoredPair(pairRecord({ status: 'released', releasedAt: 100 }))

    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' }
    })

    expect(result).toEqual({ ok: true })
    expect(mocks.releaseMentoredMentor).not.toHaveBeenCalled()
    expect(mocks.launchTaskWorkbenchDeliver).toHaveBeenCalled()
  })

  // Issue #728: the dirty-tree tick is the only source of a grant on the
  // manual path — host value in, scoped grant out, nothing otherwise.
  it('scopes the launch grant to an authorized commit when the tick is on', async () => {
    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex', commitAuthorized: true }
    })

    expect(mocks.launchTaskWorkbenchDeliver).toHaveBeenCalledWith(
      expect.objectContaining({
        grant: { commit: true, pushSource: true, createPr: true, operatorCommitOptIn: true }
      })
    )
  })

  it('states commit NOT authorized when the tick was offered but left off', async () => {
    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex', commitAuthorized: false }
    })

    const input = mocks.launchTaskWorkbenchDeliver.mock.calls[0][0]
    expect(input.grant).toEqual({ commit: false, pushSource: true, createPr: true })
  })

  it('keeps the unrestricted manual semantics when no tick was offered', async () => {
    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' }
    })

    const input = mocks.launchTaskWorkbenchDeliver.mock.calls[0][0]
    expect('grant' in input).toBe(false)
  })

  it('propagates the launcher refusal reasons unchanged', async () => {
    for (const reason of ['no-agent', 'already-delivering', 'agent-unavailable'] as const) {
      mocks.launchTaskWorkbenchDeliver.mockReturnValue({ ok: false, reason })

      const result = await submitTaskWorkbenchDeliver({
        ...BASE,
        value: { ...BASE, agent: 'codex' }
      })

      expect(result).toEqual({ ok: false, reason })
    }
  })
})

function pairRecord(overrides: Partial<MentoredPairRecord> = {}): MentoredPairRecord {
  return {
    worktreeId: BASE.worktreeId,
    runId: 'run_1',
    workerHandle: 'term_worker',
    mentorHandle: 'term_mentor',
    workerPtyId: 'pty_worker',
    workerTabId: 'worker-tab',
    mentorTabId: 'mentor-tab',
    mentorSurfaceRemote: false,
    workerAgent: 'pi',
    mentorAgent: 'claude',
    layout: 'split',
    status: 'active',
    workerPromptDelivered: true,
    retry: {
      objective: 'Mentored pair: tree',
      workerAgent: 'pi',
      primaryTabId: null,
      backendSpawned: false,
      issueUrl: null,
      repoPath: '/repo',
      baseRef: 'main',
      note: ''
    },
    createdAt: 0,
    ...overrides
  }
}

describe('submitTaskWorkbenchDeliver — delivery queue claim (issue #699)', () => {
  const RECEIPT = { taskKey: 'tk-1', attemptId: 'att-1', reviewedHead: 'a'.repeat(40) }
  const CLAIM_RESULT = {
    claimed: true,
    taskKey: 'tk-1',
    generation: 2,
    opKey: 'dq-1',
    stage: 'claimed',
    archiveDir: '/archive/tk-1'
  }

  function stubCenter(request: ReturnType<typeof vi.fn>): void {
    ;(globalThis as { window?: { api?: unknown } }).window = {
      api: { autoEvolveCenter: { request } }
    }
  }

  afterEach(() => {
    delete (globalThis as { window?: unknown }).window
  })

  it('refuses before the mentor release when the queue claim is denied', async () => {
    const request = vi.fn().mockRejectedValue(new Error('auto_evolve_center failed: delivery_lease_held'))
    stubCenter(request)

    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' },
      deliveryReceipt: RECEIPT,
      deliveryClaimItemId: 'item-1'
    })

    expect(result).toEqual({ ok: false, reason: 'already-delivering' })
    expect(request).toHaveBeenCalledWith({ action: 'delivery-claim', id: 'item-1' })
    expect(mocks.launchTaskWorkbenchDeliver).not.toHaveBeenCalled()
  })

  it('proceeds unqueued when no delivery request exists', async () => {
    const request = vi.fn().mockResolvedValue({
      status: 'ok',
      snapshot: { deliveryClaimResult: { claimed: false, reason: 'no_request' } }
    })
    stubCenter(request)

    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' },
      deliveryReceipt: RECEIPT,
      deliveryClaimItemId: 'item-1'
    })

    expect(result).toEqual({ ok: true })
    expect(mocks.launchTaskWorkbenchDeliver).toHaveBeenCalledTimes(1)
    const input = mocks.launchTaskWorkbenchDeliver.mock.calls[0][0]
    expect(input.deliveryReceipt).toEqual(RECEIPT)
    await Promise.resolve()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('merges the claim archiveDir into the receipt and reports launched on settlement', async () => {
    const request = vi.fn().mockImplementation((req: { action: string }) =>
      Promise.resolve(
        req.action === 'delivery-claim'
          ? { status: 'ok', snapshot: { deliveryClaimResult: CLAIM_RESULT } }
          : { status: 'ok', snapshot: {} }
      )
    )
    stubCenter(request)
    mocks.launchTaskWorkbenchDeliver.mockReturnValue({
      ok: true,
      tabId: 'tab-1',
      settlement: Promise.resolve({ state: 'submitted' })
    })

    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' },
      deliveryReceipt: RECEIPT,
      deliveryClaimItemId: 'item-1'
    })

    expect(result).toEqual({ ok: true })
    const input = mocks.launchTaskWorkbenchDeliver.mock.calls[0][0]
    expect(input.deliveryReceipt).toEqual({ ...RECEIPT, archiveDir: '/archive/tk-1' })
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith({
        action: 'delivery-report',
        taskKey: 'tk-1',
        generation: 2,
        opKey: 'dq-1',
        outcome: { state: 'launched' }
      })
    )
  })

  it('reports failed when the settlement is not-delivered', async () => {
    const request = vi.fn().mockImplementation((req: { action: string }) =>
      Promise.resolve(
        req.action === 'delivery-claim'
          ? { status: 'ok', snapshot: { deliveryClaimResult: CLAIM_RESULT } }
          : { status: 'ok', snapshot: {} }
      )
    )
    stubCenter(request)
    mocks.launchTaskWorkbenchDeliver.mockReturnValue({
      ok: true,
      tabId: 'tab-1',
      settlement: Promise.resolve({
        state: 'not-delivered',
        reason: { reason: 'paste-timeout' },
        alreadyNotified: false
      })
    })

    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' },
      deliveryReceipt: RECEIPT,
      deliveryClaimItemId: 'item-1'
    })

    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith({
        action: 'delivery-report',
        taskKey: 'tk-1',
        generation: 2,
        opKey: 'dq-1',
        outcome: { state: 'failed', reason: 'paste-timeout' }
      })
    )
  })

  it('reports uncertain when the settlement cannot prove a turn began', async () => {
    const request = vi.fn().mockImplementation((req: { action: string }) =>
      Promise.resolve(
        req.action === 'delivery-claim'
          ? { status: 'ok', snapshot: { deliveryClaimResult: CLAIM_RESULT } }
          : { status: 'ok', snapshot: {} }
      )
    )
    stubCenter(request)
    mocks.launchTaskWorkbenchDeliver.mockReturnValue({
      ok: true,
      tabId: 'tab-1',
      settlement: Promise.resolve({ state: 'unconfirmed', reason: { reason: 'observed-no-turn' } })
    })

    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' },
      deliveryReceipt: RECEIPT,
      deliveryClaimItemId: 'item-1'
    })

    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith({
        action: 'delivery-report',
        taskKey: 'tk-1',
        generation: 2,
        opKey: 'dq-1',
        outcome: { state: 'uncertain' }
      })
    )
  })

  it('reports uncertain when the settlement rejects', async () => {
    const request = vi.fn().mockImplementation((req: { action: string }) =>
      Promise.resolve(
        req.action === 'delivery-claim'
          ? { status: 'ok', snapshot: { deliveryClaimResult: CLAIM_RESULT } }
          : { status: 'ok', snapshot: {} }
      )
    )
    stubCenter(request)
    mocks.launchTaskWorkbenchDeliver.mockReturnValue({
      ok: true,
      tabId: 'tab-1',
      settlement: Promise.reject(new Error('observer died'))
    })

    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex' },
      deliveryReceipt: RECEIPT,
      deliveryClaimItemId: 'item-1'
    })

    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith({
        action: 'delivery-report',
        taskKey: 'tk-1',
        generation: 2,
        opKey: 'dq-1',
        outcome: { state: 'uncertain' }
      })
    )
  })
})
