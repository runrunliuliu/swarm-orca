import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const callMock = vi.fn()
const statusMock = vi.fn()

vi.mock('../../format', () => ({ printResult: vi.fn() }))

import { ORCHESTRATION_HANDLERS } from '../orchestration'
import { printResult } from '../../format'
import { ORCHESTRATION_COMMAND_SPECS } from '../../specs/orchestration'
import { RuntimeClientError } from '../../runtime/types'
import { PEER_TRIAL_RUNTIME_CAPABILITY } from '../../../shared/peer-trial'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function status(capabilities: string[], reachable = true) {
  return { result: { runtime: { reachable, capabilities } } }
}

const client = () => ({ call: callMock, getCliStatus: statusMock })

function invoke(command: string, flags: Map<string, string | boolean>, json = true) {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handlers read only flags, client and json from this context.
  return ORCHESTRATION_HANDLERS[command]({ flags, client: client(), cwd: '/tmp', json } as never)
}

function requestFile(): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-peer-cli-'))
  roots.push(root)
  const path = join(root, 'request.json')
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      plan: { schemaVersion: 1, trialId: 'trial-alpha' },
      planSha256: 'a'.repeat(64),
      workingDir: '/srv/work',
      archiveDir: '/srv/archive',
      authorization: { refs: [{ path: '/srv/policy.json', sha256: 'b'.repeat(64) }] },
      idempotencyKey: 'idem-key-alpha-0001'
    })
  )
  return path
}

const RECEIPT = {
  schemaVersion: 1,
  launchId: 'peertrial_abc123',
  state: 'accepted',
  planSha256: 'a'.repeat(64),
  resolved: {
    peers: 3,
    runs: 2,
    worktrees: 3,
    workerLimit: 2,
    controllerLimit: 1,
    controllerCapacity: 1
  },
  launchReceipt: {
    schemaVersion: 1,
    launchId: 'peertrial_abc123',
    planSha256: 'a'.repeat(64),
    recordedAt: '2026-01-01T00:00:00.000Z',
    authorization: { refs: [] },
    supervision: { kind: 'process-group' }
  },
  effectsApplied: true
}

describe('orchestration peer CLI', () => {
  beforeEach(() => {
    callMock.mockReset()
    statusMock.mockReset()
    vi.mocked(printResult).mockReset()
    statusMock.mockResolvedValue(status([PEER_TRIAL_RUNTIME_CAPABILITY]))
  })

  it('refuses on a host that does not advertise the Peer bridge, without calling the method', async () => {
    statusMock.mockResolvedValue(status([]))
    const failure = await invoke(
      'orchestration peer-launch',
      new Map([['request', requestFile()]])
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(RuntimeClientError)
    expect((failure as RuntimeClientError).code).toBe('peer_capability_missing')
    expect(callMock).not.toHaveBeenCalled()
    expect(printResult).not.toHaveBeenCalled()
  })

  it('sends the request file unchanged and reports the receipt', async () => {
    callMock.mockResolvedValue({ result: RECEIPT })
    const path = requestFile()
    await invoke('orchestration peer-launch', new Map([['request', path]]))
    const [method, params] = callMock.mock.calls[0]!
    expect(method).toBe('orchestration.peerLaunch')
    expect(params).toMatchObject({ idempotencyKey: 'idem-key-alpha-0001' })
    expect(printResult).toHaveBeenCalled()
  })

  it('refuses a request file that is not JSON', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orca-peer-cli-bad-'))
    roots.push(root)
    const path = join(root, 'request.json')
    writeFileSync(path, 'not json')
    const failure = await invoke('orchestration peer-launch', new Map([['request', path]])).catch(
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(RuntimeClientError)
    expect((failure as RuntimeClientError).code).toBe('peer_plan_invalid')
    expect(callMock).not.toHaveBeenCalled()
  })

  it('passes Peer list pagination to the runtime and reports the rows', async () => {
    callMock.mockResolvedValue({
      result: {
        schemaVersion: 1,
        launches: [
          {
            launchId: 'peertrial_list01',
            planSha256: 'a'.repeat(64),
            trialId: 'trial-alpha',
            state: 'accepted',
            counts: {
              peers: 3,
              runs: 2,
              worktrees: 3,
              workerLimit: 2,
              controllerLimit: 1,
              controllerCapacity: 1
            },
            boardEnabled: false,
            evaluator: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z'
          }
        ],
        nextCursor: 'next-page'
      }
    })
    await invoke(
      'orchestration peer-list',
      new Map<string, string | boolean>([
        ['limit', '2'],
        ['cursor', 'previous-page']
      ])
    )
    expect(callMock).toHaveBeenCalledWith('orchestration.peerList', {
      schemaVersion: 1,
      limit: 2,
      cursor: 'previous-page'
    })
    expect(printResult).toHaveBeenCalled()
  })

  it('asks for the bounded default page when no limit is given', async () => {
    callMock.mockResolvedValue({ result: { schemaVersion: 1, launches: [], nextCursor: null } })
    await invoke('orchestration peer-list', new Map())
    expect(callMock).toHaveBeenCalledWith('orchestration.peerList', {
      schemaVersion: 1,
      limit: 20
    })
  })

  it('sends the launch id for status and the reason plus key for stop', async () => {
    callMock.mockResolvedValue({
      result: {
        schemaVersion: 1,
        launchId: 'peertrial_abc123',
        state: 'unknown',
        planSha256: 'a'.repeat(64),
        projection: {
          launch: { state: 'accepted', source: 'native_bridge', observedAt: 'x' },
          scheduler: { state: 'running', source: 'native_process', observedAt: 'x' },
          stop: { state: 'none', source: 'native_bridge', observedAt: null },
          trial: { state: 'unknown', source: 'unknown', observedAt: null }
        },
        counts: {
          peers: 3,
          runs: 2,
          worktrees: 3,
          workerLimit: 2,
          controllerLimit: 1,
          controllerCapacity: 1,
          source: 'plan',
          observedAt: 'x'
        },
        gaps: [{ code: 'runner_journal_unavailable', detail: 'no journal' }]
      }
    })
    await invoke('orchestration peer-status', new Map([['launch', 'peertrial_abc123']]))
    expect(callMock).toHaveBeenLastCalledWith('orchestration.peerStatus', {
      schemaVersion: 1,
      launchId: 'peertrial_abc123'
    })

    callMock.mockResolvedValue({
      result: {
        schemaVersion: 1,
        launchId: 'peertrial_abc123',
        state: 'stop_requested',
        acceptedAt: '2026-01-01T00:00:00.000Z',
        delivery: 'sent',
        replayed: false
      }
    })
    await invoke(
      'orchestration peer-stop',
      new Map<string, string | boolean>([
        ['launch', 'peertrial_abc123'],
        ['reason', 'trial finished'],
        ['idempotency-key', 'idem-stop-0001']
      ])
    )
    expect(callMock).toHaveBeenLastCalledWith('orchestration.peerStop', {
      schemaVersion: 1,
      launchId: 'peertrial_abc123',
      reason: 'trial finished',
      idempotencyKey: 'idem-stop-0001'
    })
  })
})

describe('peer command specs', () => {
  const specFor = (path: string) =>
    ORCHESTRATION_COMMAND_SPECS.find((spec) => spec.path.join(' ') === path)

  it('declares the four verbs and the capability each needs', () => {
    for (const path of [
      'orchestration peer-launch',
      'orchestration peer-list',
      'orchestration peer-status',
      'orchestration peer-stop'
    ]) {
      const spec = specFor(path)
      expect(spec).toBeDefined()
      expect(spec?.notes?.join('\n')).toContain('orchestration.peer.v1')
    }
  })

  it('keeps the stop flags and says acceptance is not quiescence', () => {
    const spec = specFor('orchestration peer-stop')
    expect(spec?.allowedFlags).toEqual(
      expect.arrayContaining(['launch', 'reason', 'idempotency-key'])
    )
    expect(spec?.notes?.join('\n')).toContain('acceptance, not quiescence')
  })

  it('offers list pagination and says a launch state is not the trial state', () => {
    const spec = specFor('orchestration peer-list')
    expect(spec?.allowedFlags).toEqual(expect.arrayContaining(['limit', 'cursor']))
    const notes = spec?.notes?.join('\n')
    expect(notes).toContain('Read-only')
    expect(notes).toContain('not the trial state')
  })
})
