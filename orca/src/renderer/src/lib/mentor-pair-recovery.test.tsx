// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMentoredPairRecovery } from '@/app-shell/use-mentored-pair-recovery'
import { MentoredPairBar } from '@/components/mentor-pair-bar'
import { submitTaskWorkbenchDeliver } from './task-workbench/task-workbench-deliver-submit'
import { recoverMentoredPair, recoverMentoredPairs } from './mentor-pair-recovery'
import { readSavedMentoredPairs, saveMentoredPair } from './mentor-pair-persistence'
import { _resetMentoredPairsForTest, getMentoredPair, upsertMentoredPair } from './mentor-pair-state'

const { callRpc, degradePair, launchDelivery, route, state } = vi.hoisted(() => ({
  callRpc: vi.fn(),
  degradePair: vi.fn(),
  launchDelivery: vi.fn(),
  route: vi.fn(),
  state: { terminalStartupRestorationReady: true, runtimeEnvironments: [] as unknown[] }
}))
vi.mock('@/lib/mentor-pair-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  degradeMentoredPairToSingleAgent: degradePair
}))
vi.mock('@/store', () => ({
  useAppStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
    getState: () => state
  })
}))
vi.mock('@/runtime/runtime-rpc-client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  callRuntimeRpc: callRpc
}))
vi.mock('./worktree-operation-route', () => ({ resolveWorktreeOperationRoute: route }))
vi.mock('./mentor-pair-launch', () => ({
  runtimeTargetForWorktree: () => ({ kind: 'local' }),
  retryMentoredPairLaunch: vi.fn()
}))
vi.mock('./swarm-launch-prompt-delivery', () => ({
  deliverSubmittedLaunchPromptWhenReady: vi.fn()
}))
vi.mock('@/runtime/runtime-deliver-archive-root-client', () => ({
  readTaskWorkbenchDeliverArchiveRoot: async () => null
}))
vi.mock('./task-workbench/task-workbench-deliver-model-read', () => ({
  validateTaskWorkbenchDeliverModel: async () => true
}))
vi.mock('./task-workbench/task-workbench-deliver-launch', () => ({
  launchTaskWorkbenchDeliver: launchDelivery
}))

const worktreeId = 'repo::/test/worktree'
const delivery = {
  worktreeId,
  source: 'task_page',
  value: {
    targetBranch: 'main',
    integrationMode: 'pr',
    mergePullRequest: false,
    closeIssue: false,
    archiveAfter: false
  }
} as const
const terminals = [
  { handle: 'current-worker', ptyId: 'worker-pty', incarnationId: 'worker-incarnation' },
  { handle: 'current-mentor', ptyId: 'mentor-pty', incarnationId: 'mentor-incarnation' }
].map((terminal) => ({
  ...terminal,
  executionHostId: 'local',
  worktreeId,
  connected: true
}))
const activeRun = {
  id: 'run_1',
  objective: 'Mentored pair: test',
  kind: 'manual',
  retired_at: null
}
const list = {
  terminals,
  truncated: false,
  hostScope: { hostIds: ['local'], omittedHostIds: [] }
}

function writeSavedPair(runtimeEnvironmentId: string | null = null): void {
  saveMentoredPair({
    worktreeId,
    runtimeEnvironmentId,
    runId: activeRun.id,
    worker: { ...terminals[0], handle: 'old-worker' },
    mentor: { ...terminals[1], handle: 'old-mentor' },
    workerAgent: 'pi',
    mentorAgent: 'claude',
    layout: 'split',
    createdAt: 42
  })
  _resetMentoredPairsForTest()
}

/** A `mentoredPairList` row as the runtime returns it — the #599 source of truth. */
function runtimePairRecord(overrides: Record<string, unknown> = {}) {
  return {
    worktreeId,
    runId: activeRun.id,
    worker: {
      handle: 'old-worker',
      ptyId: 'worker-pty',
      incarnationId: 'worker-incarnation',
      executionHostId: 'local'
    },
    mentor: {
      handle: 'old-mentor',
      ptyId: 'mentor-pty',
      incarnationId: 'mentor-incarnation',
      executionHostId: 'local'
    },
    workerAgent: 'pi',
    mentorAgent: 'claude',
    mentorModel: null,
    layout: 'split',
    status: 'active',
    source: 'auto_evolve',
    releasedAt: null,
    lastTurnCount: null,
    barDismissed: false,
    createdAt: 42,
    updatedAt: 900,
    ...overrides
  }
}

function mockRuntimePairs(pairs: unknown[], run: unknown = activeRun): void {
  callRpc.mockImplementation(async (_target: unknown, method: string) => {
    if (method === 'orchestration.mentoredPairList') {
      return { pairs }
    }
    if (method === 'terminal.list') {
      return list
    }
    if (method === 'orchestration.runCurrent') {
      return { run, coordinatorPolicy: null }
    }
    return {}
  })
}

function Surface() {
  useMentoredPairRecovery()
  return <MentoredPairBar worktreeId={worktreeId} />
}

describe('after a renderer reload', () => {
  beforeEach(() => {
    route.mockReturnValue({ executionHostId: 'local', runtimeEnvironmentId: null })
    callRpc.mockImplementation(async (_target: unknown, method: string) => {
      switch (method) {
        case 'terminal.list':
          return list
        case 'orchestration.runCurrent':
          return { run: activeRun, coordinatorPolicy: null }
        case 'orchestration.check':
          return { count: 1 }
        case 'orchestration.inbox':
          return {
            count: 2,
            messages: [
              {
                id: 'msg_1',
                run_id: 'run_1',
                from_handle: 'current-worker',
                to_handle: 'current-mentor',
                type: 'question',
                subject: 'plan-gate',
                body: 'ready',
                created_at: '2026-12-26T00:00:00Z',
                sequence: 1
              }
            ]
          }
        case 'terminal.close':
          return { close: { handle: 'current-mentor', ptyKilled: true } }
        case 'orchestration.send':
        case 'orchestration.runUnbind':
        case 'orchestration.mentoredPairPatch':
        case 'orchestration.mentoredPairDelete':
          return {}
        // An unreachable/old host answers mentoredPairList with a failure the
        // wrappers map to null; an empty list keeps the localStorage backfill
        // path exercised while the upsert refusal falls back to saved rows.
        case 'orchestration.mentoredPairList':
          return { pairs: [] }
        case 'orchestration.mentoredPairUpsert':
          throw new Error('upsert refused')
        default:
          throw new Error(`unexpected RPC ${method}`)
      }
    })
    launchDelivery.mockReturnValue({ ok: true })
  })

  afterEach(() => {
    cleanup()
    _resetMentoredPairsForTest()
    localStorage.clear()
    vi.clearAllMocks()
  })

  it('restores the collaboration bar at startup, releases into released state, and supports history + dismiss', async () => {
    writeSavedPair()
    render(<Surface />)
    const release = await screen.findByRole('button', { name: 'Release Mentor' })
    expect(callRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.runCurrent',
      { from: 'current-worker' },
      expect.anything()
    )
    expect(callRpc.mock.calls.some((call) => call[1] === 'terminal.close')).toBe(false)

    fireEvent.click(release)

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Release Mentor' })).toBeNull())
    expect(await screen.findByRole('button', { name: 'Re-enable Mentor' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'View history' })).toBeTruthy()
    expect(callRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'terminal.close',
      { terminal: 'current-mentor' },
      expect.anything()
    )
    expect(callRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.runUnbind',
      { run: 'run_1', from: 'current-worker' },
      expect.anything()
    )
    expect(readSavedMentoredPairs()).toMatchObject([{ worktreeId, status: 'released' }])

    // Dismissing hides the bar without deleting the saved released record.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss released Mentor bar' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Re-enable Mentor' })).toBeNull())
    expect(readSavedMentoredPairs()).toMatchObject([
      { worktreeId, status: 'released', barDismissed: true }
    ])
  })

  it('restores and releases on the owning runtime before delivery can launch', async () => {
    writeSavedPair('paired')
    route.mockReturnValue({ executionHostId: 'runtime:paired', runtimeEnvironmentId: 'paired' })
    launchDelivery.mockImplementation(() => {
      expect(getMentoredPair(worktreeId)?.status).toBe('released')
      expect(callRpc).toHaveBeenCalledWith(
        { kind: 'environment', environmentId: 'paired' },
        'orchestration.runUnbind',
        { run: 'run_1', from: 'current-worker' },
        expect.anything()
      )
      return { ok: true }
    })
    await expect(submitTaskWorkbenchDeliver(delivery)).resolves.toEqual({ ok: true })
    expect(launchDelivery).toHaveBeenCalledOnce()
  })

  it.each([
    ['unbound', null],
    ['retired', { ...activeRun, retired_at: '2026-01-01T00:00:00Z' }],
    ['replaced', { ...activeRun, id: 'another-run' }]
  ])('degrades a saved pair to released when its Run is %s', async (_name, run) => {
    writeSavedPair()
    callRpc.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'terminal.list') {
        return list
      }
      if (method === 'orchestration.runCurrent') {
        return { run, coordinatorPolicy: null }
      }
      if (method === 'orchestration.mentoredPairList') {
        return { pairs: [] }
      }
      if (method === 'orchestration.mentoredPairUpsert') {
        throw new Error('upsert refused')
      }
      return {}
    })
    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(true)
    expect(getMentoredPair(worktreeId)?.status).toBe('released')
    expect(readSavedMentoredPairs()).toMatchObject([{ worktreeId, status: 'released' }])
    expect(callRpc.mock.calls.map((call) => call[1])).toEqual([
      'orchestration.mentoredPairList',
      'orchestration.mentoredPairUpsert',
      'terminal.list',
      'orchestration.runCurrent'
    ])
  })

  it('restores a saved released pair directly without querying live terminals', async () => {
    saveMentoredPair({
      worktreeId,
      runtimeEnvironmentId: null,
      runId: activeRun.id,
      worker: { ...terminals[0], handle: 'old-worker' },
      mentor: { ...terminals[1], handle: 'old-mentor' },
      workerAgent: 'pi',
      mentorAgent: 'claude',
      layout: 'split',
      status: 'released',
      releasedAt: 99,
      lastTurnCount: 4,
      createdAt: 42
    })
    _resetMentoredPairsForTest()

    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(true)
    expect(getMentoredPair(worktreeId)).toMatchObject({
      status: 'released',
      releasedAt: 99,
      lastTurnCount: 4
    })
    // Only the runtime row probe + refused backfill ran; a released saved row
    // restores without touching live terminals.
    expect(callRpc.mock.calls.map((call) => call[1])).toEqual([
      'orchestration.mentoredPairList',
      'orchestration.mentoredPairUpsert'
    ])
  })

  it('restores an active pair that exists only as a runtime row (auto-evolve launch)', async () => {
    // No localStorage entry at all: the runtime row alone must surface the bar.
    expect(readSavedMentoredPairs()).toEqual([])
    mockRuntimePairs([runtimePairRecord()])

    await recoverMentoredPairs()

    expect(getMentoredPair(worktreeId)).toMatchObject({
      status: 'active',
      runId: activeRun.id,
      workerHandle: 'current-worker',
      mentorHandle: 'current-mentor',
      workerAgent: 'pi',
      mentorAgent: 'claude'
    })
    expect(callRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.mentoredPairList',
      {},
      expect.anything()
    )
  })

  it('restores a released runtime row without reading live terminals', async () => {
    mockRuntimePairs([
      runtimePairRecord({
        status: 'released',
        releasedAt: 55,
        lastTurnCount: 2,
        updatedAt: 901
      })
    ])

    await recoverMentoredPairs()

    expect(getMentoredPair(worktreeId)).toMatchObject({
      status: 'released',
      releasedAt: 55,
      lastTurnCount: 2
    })
    expect(callRpc.mock.calls.map((call) => call[1])).toEqual([
      'orchestration.mentoredPairList'
    ])
  })

  it('marks a dead runtime row released and patches the runtime with the runId guard', async () => {
    mockRuntimePairs([runtimePairRecord({ updatedAt: 902 })], null)

    await recoverMentoredPairs()

    expect(getMentoredPair(worktreeId)?.status).toBe('released')
    expect(callRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.mentoredPairPatch',
      {
        worktreeId,
        runId: activeRun.id,
        patch: expect.objectContaining({ status: 'released' })
      },
      expect.anything()
    )
  })

  it('re-probes the runtime row for a cached released pair (A→B re-enable)', async () => {
    writeSavedPair()
    mockRuntimePairs([
      runtimePairRecord({ status: 'released', releasedAt: 77, updatedAt: 910 })
    ])
    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(true)
    expect(getMentoredPair(worktreeId)?.status).toBe('released')

    // The pair was re-enabled under a new Run: the cached `released` record
    // must not short-circuit the probe or mask the row's newer verdict.
    mockRuntimePairs(
      [
        runtimePairRecord({
          runId: 'run_2',
          status: 'active',
          releasedAt: null,
          updatedAt: 950
        })
      ],
      { ...activeRun, id: 'run_2' }
    )
    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(true)
    expect(getMentoredPair(worktreeId)).toMatchObject({
      status: 'active',
      runId: 'run_2'
    })
  })

  it('blocks the delivery lookup when the runtime list is unverifiable', async () => {
    // Timeout/transport/malformed is not "no pair": a runtime-only active
    // Mentor would be invisible, so the gate must answer false and let the
    // caller retry — even when a stale localStorage copy exists (#599).
    writeSavedPair()
    callRpc.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'orchestration.mentoredPairList') {
        throw new Error('runtime unreachable')
      }
      if (method === 'terminal.list') {
        return list
      }
      if (method === 'orchestration.runCurrent') {
        return { run: activeRun, coordinatorPolicy: null }
      }
      return {}
    })

    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(false)
    expect(getMentoredPair(worktreeId)).toBeUndefined()
    expect(readSavedMentoredPairs()).toHaveLength(1)
  })

  it('blocks the delivery lookup on timeout with no local data at all', async () => {
    callRpc.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'orchestration.mentoredPairList') {
        throw new Error('runtime unreachable')
      }
      return {}
    })

    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(false)
    expect(getMentoredPair(worktreeId)).toBeUndefined()
  })

  it('blocks the delivery lookup on a malformed list answer', async () => {
    callRpc.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'orchestration.mentoredPairList') {
        return { pairs: 'not-an-array' }
      }
      return {}
    })

    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(false)
  })

  it('keeps a cached released pair blocked while the runtime is unverifiable', async () => {
    // The row could have been re-enabled under a new Run; an unreachable
    // runtime cannot prove otherwise, so released-cache is not an answer.
    writeSavedPair()
    mockRuntimePairs([
      runtimePairRecord({ status: 'released', releasedAt: 77, updatedAt: 910 })
    ])
    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(true)
    expect(getMentoredPair(worktreeId)?.status).toBe('released')

    callRpc.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'orchestration.mentoredPairList') {
        throw new Error('runtime unreachable')
      }
      return {}
    })
    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(false)
    expect(getMentoredPair(worktreeId)?.status).toBe('released')
  })

  it('treats method_not_found as an old host and uses the saved path', async () => {
    writeSavedPair()
    const missing = Object.assign(new Error('unknown method'), {
      code: 'method_not_found'
    })
    callRpc.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'orchestration.mentoredPairList') {
        throw missing
      }
      if (method === 'terminal.list') {
        return list
      }
      if (method === 'orchestration.runCurrent') {
        return { run: activeRun, coordinatorPolicy: null }
      }
      return {}
    })

    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(true)
    expect(getMentoredPair(worktreeId)?.status).toBe('active')
  })

  it('answers true on a verified empty list with no local data', async () => {
    mockRuntimePairs([])
    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(true)
    expect(getMentoredPair(worktreeId)).toBeUndefined()
  })

  it('blocks the delivery lookup when the worktree route cannot be resolved', async () => {
    // Ambiguous/missing owner: no runtime target can be proven, so neither a
    // runtime row nor a saved row is verifiable — the gate fails closed even
    // with nothing cached locally.
    route.mockReturnValue(null)
    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(false)
    expect(getMentoredPair(worktreeId)).toBeUndefined()
    expect(callRpc).not.toHaveBeenCalled()
  })

  it('blocks the delivery lookup on an unresolvable route even with a saved pair', async () => {
    writeSavedPair()
    route.mockReturnValue(null)
    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(false)
    expect(getMentoredPair(worktreeId)).toBeUndefined()
    expect(readSavedMentoredPairs()).toHaveLength(1)
  })

  it('lets an unverifiable sweep leave saved rows untouched for the gate to judge', async () => {
    // unavailable must not write fallback state: the sweep skips the target
    // entirely and the gate independently answers false on its own probe.
    writeSavedPair()
    callRpc.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'orchestration.mentoredPairList') {
        throw new Error('runtime unreachable')
      }
      return {}
    })

    await recoverMentoredPairs()
    expect(getMentoredPair(worktreeId)).toBeUndefined()
    expect(readSavedMentoredPairs()).toHaveLength(1)

    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(false)
    expect(getMentoredPair(worktreeId)).toBeUndefined()
  })

  it('does not let a sweep saved-fallback satisfy the delivery gate', async () => {
    // The sweep's saved-kind reconcile is non-authoritative: while it is
    // still in flight the gate must run its own runtime probe instead of
    // adopting the fallback's result through a shared in-flight slot.
    writeSavedPair()
    let listCalls = 0
    let releaseSweepList!: (value: unknown) => void
    const sweepListGate = new Promise((resolve) => {
      releaseSweepList = resolve
    })
    callRpc.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'orchestration.mentoredPairList') {
        return { pairs: [] }
      }
      if (method === 'orchestration.mentoredPairUpsert') {
        throw new Error('upsert refused')
      }
      if (method === 'terminal.list') {
        listCalls += 1
        if (listCalls === 1) {
          return sweepListGate
        }
        return list
      }
      if (method === 'orchestration.runCurrent') {
        return { run: activeRun, coordinatorPolicy: null }
      }
      return {}
    })

    const sweep = recoverMentoredPairs()
    // Let the sweep reach its hanging terminal.list inside the saved reconcile.
    await vi.waitFor(() => expect(listCalls).toBe(1))

    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(true)
    // The gate reconciled on its own read (second terminal.list), not by
    // awaiting the sweep's saved fallback.
    expect(listCalls).toBe(2)
    expect(getMentoredPair(worktreeId)?.status).toBe('active')

    releaseSweepList(list)
    await sweep
  })

  it('retires the localStorage copy once the runtime row is authoritative', async () => {
    writeSavedPair()
    mockRuntimePairs([runtimePairRecord()])

    await recoverMentoredPairs()

    expect(readSavedMentoredPairs()).toEqual([])
    expect(getMentoredPair(worktreeId)?.status).toBe('active')
  })

  it('migrates a saved row into the runtime and retires the localStorage copy', async () => {
    writeSavedPair()
    const runtimeRows: Record<string, unknown>[] = []
    callRpc.mockImplementation(
      async (_target: unknown, method: string, params?: { pair?: Record<string, unknown> }) => {
        if (method === 'orchestration.mentoredPairList') {
          return { pairs: runtimeRows }
        }
        if (method === 'orchestration.mentoredPairUpsert') {
          const pair = { ...params?.pair, updatedAt: 901 }
          runtimeRows.push(pair)
          return { pair }
        }
        if (method === 'terminal.list') {
          return list
        }
        if (method === 'orchestration.runCurrent') {
          return { run: activeRun, coordinatorPolicy: null }
        }
        return {}
      }
    )

    await recoverMentoredPairs()

    expect(readSavedMentoredPairs()).toEqual([])
    expect(getMentoredPair(worktreeId)?.status).toBe('active')
  })

  it('removes a cached pair the authoritative runtime no longer lists', async () => {
    mockRuntimePairs([runtimePairRecord()])
    await recoverMentoredPairs()
    expect(getMentoredPair(worktreeId)?.status).toBe('active')

    mockRuntimePairs([])
    await recoverMentoredPairs()

    expect(getMentoredPair(worktreeId)).toBeUndefined()
  })

  it('does not substitute a new Mentor PTY or degrade its saved identity during host loss', async () => {
    writeSavedPair()
    const replacement = { ...terminals[1], incarnationId: 'different-incarnation' }
    let hostLost = true
    callRpc.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'terminal.list') {
        return hostLost
          ? {
              ...list,
              terminals: [terminals[0], replacement],
              hostScope: { hostIds: [], omittedHostIds: ['local'] }
            }
          : { ...list, terminals: [terminals[0], replacement] }
      }
      if (method === 'orchestration.runCurrent') {
        return { run: activeRun, coordinatorPolicy: null }
      }
      if (method === 'orchestration.mentoredPairList') {
        return { pairs: [] }
      }
      if (method === 'orchestration.mentoredPairUpsert') {
        throw new Error('upsert refused')
      }
      return {}
    })
    await expect(submitTaskWorkbenchDeliver(delivery)).resolves.toEqual({
      ok: false,
      reason: 'mentor-release-failed'
    })
    expect(launchDelivery).not.toHaveBeenCalled()
    expect(getMentoredPair(worktreeId)).toBeUndefined()
    expect(readSavedMentoredPairs()).toHaveLength(1)

    hostLost = false
    await expect(recoverMentoredPair(worktreeId)).resolves.toBe(true)
    expect(getMentoredPair(worktreeId)?.status).toBe('released')
    expect(readSavedMentoredPairs()).toMatchObject([{ worktreeId, status: 'released' }])
  })

  it('resets history drawer on worktree switch and shows distinct error copy on run-create failure', async () => {
    const otherWorktreeId = 'repo-1::/tmp/wt-other'
    saveMentoredPair({
      worktreeId,
      runtimeEnvironmentId: null,
      runId: 'run-first',
      worker: terminals[0],
      mentor: terminals[1],
      workerAgent: 'pi',
      mentorAgent: 'claude',
      layout: 'split',
      status: 'released',
      releasedAt: 100,
      lastTurnCount: 2,
      createdAt: 42
    })
    saveMentoredPair({
      worktreeId: otherWorktreeId,
      runtimeEnvironmentId: null,
      runId: 'run-second',
      worker: { ...terminals[0], handle: 'worker-other', ptyId: 'pty-worker-other' },
      mentor: { ...terminals[1], handle: 'mentor-other', ptyId: 'pty-mentor-other' },
      workerAgent: 'pi',
      mentorAgent: 'claude',
      layout: 'tabs',
      status: 'released',
      releasedAt: 101,
      lastTurnCount: 1,
      createdAt: 43
    })
    _resetMentoredPairsForTest()
    await recoverMentoredPair(worktreeId)
    await recoverMentoredPair(otherWorktreeId)

    let resolveFirstHistory: ((value: unknown) => void) | undefined
    callRpc.mockImplementation((_target: unknown, method: string) => {
      if (method === 'orchestration.inbox') {
        return new Promise((resolve) => {
          resolveFirstHistory = resolve
        })
      }
      if (method === 'terminal.list') {
        return Promise.resolve({
          ...list,
          terminals: [{ ...terminals[0], agentIdentity: 'pi', connected: true }]
        })
      }
      if (method === 'orchestration.runCreate') {
        return Promise.reject(new Error('run_create_refused'))
      }
      return Promise.resolve({})
    })

    const { rerender } = render(<MentoredPairBar worktreeId={worktreeId} />)
    fireEvent.click(screen.getByRole('button', { name: 'View history' }))
    expect(screen.getByText('Mentored mailbox history')).toBeTruthy()

    // Switch worktree while the first Run's history request is still in flight.
    rerender(<MentoredPairBar worktreeId={otherWorktreeId} />)
    resolveFirstHistory?.({
      messages: [
        {
          id: 'stale-msg',
          run_id: 'run-first',
          from_handle: 'term-worker',
          to_handle: 'term-mentor',
          type: 'question',
          subject: 'stale-subject',
          body: 'should not leak',
          sequence: 1
        }
      ]
    })
    await waitFor(() => {
      expect(screen.queryByText('stale-subject')).toBeNull()
      expect(screen.queryByText('Mentored mailbox history')).toBeNull()
    })

    // Back on the first worktree, trigger re-enable with runCreate failing.
    rerender(<MentoredPairBar worktreeId={worktreeId} />)
    fireEvent.click(screen.getByRole('button', { name: 'Re-enable Mentor' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start Mentor' }))
    await waitFor(() => {
      expect(
        screen.getByText(
          'Could not re-enable Mentor; failed to create a new collaboration Run.'
        )
      ).toBeTruthy()
    })
  })

  it('keeps the in-flight action guard across a worktree switch', async () => {
    const otherWorktreeId = 'repo-1::/tmp/wt-other'
    upsertMentoredPair({
      worktreeId,
      runId: 'run_1',
      workerHandle: terminals[0].handle,
      workerPtyId: terminals[0].ptyId,
      mentorHandle: terminals[1].handle,
      mentorPtyId: terminals[1].ptyId,
      workerTabId: null,
      mentorTabId: null,
      mentorSurfaceRemote: false,
      workerAgent: 'pi',
      mentorAgent: 'claude',
      layout: 'split',
      status: 'mentor-failed',
      workerPromptDelivered: false,
      retry: null,
      createdAt: 42
    })
    let finishDegrade: ((value: unknown) => void) | undefined
    degradePair.mockImplementation(
      () => new Promise((resolve) => { finishDegrade = resolve })
    )
    callRpc.mockResolvedValue({ count: 0, messages: [] })

    const { rerender } = render(<MentoredPairBar worktreeId={worktreeId} />)
    fireEvent.click(screen.getByRole('button', { name: 'Continue as single agent' }))
    expect(degradePair).toHaveBeenCalledTimes(1)

    rerender(<MentoredPairBar worktreeId={otherWorktreeId} />)
    rerender(<MentoredPairBar worktreeId={worktreeId} />)
    expect(
      screen.getByRole('button', { name: 'Continue as single agent' }).hasAttribute('disabled')
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Continue as single agent' }))
    expect(degradePair).toHaveBeenCalledTimes(1)

    finishDegrade?.({ ok: true })
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Continue as single agent' }).hasAttribute('disabled')
      ).toBe(false)
    })
  })
})
