import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COORD, strictCoordinatorHarness } from '../../../strict-coordinator-test-fixture'
import { resultOf } from '../../../orchestration-session-caller-test-fixture'
import {
  insertStartGrant,
  objectiveHashOf,
  type StartGrant
} from '../../../../orchestration/start-grant-policy'

const OBJECTIVE = 'run the deterministic exploration'
const GRANT = '3a7c2f10-58d8-4f53-9f0e-6f1d2c3b4a55'

function grant(overrides: Partial<StartGrant> = {}): StartGrant {
  const objectiveText = overrides.objectiveText ?? OBJECTIVE
  return {
    schemaVersion: 1,
    kind: 'start_grant',
    grantId: overrides.grantId ?? GRANT,
    objectiveText,
    objectiveHash: objectiveHashOf(objectiveText),
    taskSource: { path: '/tmp/approval.md', sha256: 'a'.repeat(64) },
    authorizationRefs: [],
    maxWorkers: 4,
    repos: [{ repoId: 'repo-1', worktreeIds: null }],
    writableRoots: [],
    spend: { kind: 'none' },
    deadline: new Date(Date.now() + 3_600_000).toISOString(),
    minter: {
      terminalHandle: 'term_operator',
      paneKey: 'tab:9aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      processIncarnation: 'pty-operator:1',
      launchTokenHash: 'b'.repeat(64),
      hostScope: { kind: 'local', hostId: 'local' }
    },
    mintedAt: new Date(Date.now() - 60_000).toISOString(),
    executionAuthorized: false
  }
}

describe('controller launch role at the strict entry points', () => {
  let h: ReturnType<typeof strictCoordinatorHarness>
  beforeEach(() => {
    h = strictCoordinatorHarness(false)
  })
  afterEach(() => h.close())

  it('reports the verified role without touching Run state', async () => {
    const baseline = h.db.listRuns({}).runs.length

    expect(
      resultOf(await h.call('orchestration.strictCallerCheck', { from: COORD }, COORD))
    ).toMatchObject({ coordinatorPolicy: 'strict-v1', role: 'coordinator', effectsApplied: false })

    vi.spyOn(h.runtime, 'getOrchestrationLaunchRole').mockReturnValue('controller')
    expect(
      resultOf(await h.call('orchestration.strictCallerCheck', { from: COORD }, COORD))
    ).toMatchObject({ role: 'controller', effectsApplied: false })
    expect(h.db.listRuns({}).runs.length).toBe(baseline)
  })

  it('refuses runCreateStrict for a controller and writes no Run', async () => {
    const baseline = h.db.listRuns({}).runs.length
    vi.spyOn(h.runtime, 'getOrchestrationLaunchRole').mockReturnValue('controller')

    expect(
      await h.call('orchestration.runCreateStrict', { from: COORD, objective: 'bypass' }, COORD)
    ).toMatchObject({ ok: false, error: { code: 'controller_requires_start_grant' } })
    expect(h.db.listRuns({}).runs.length).toBe(baseline)
  })

  it('admits a controller to a granted Run create', async () => {
    insertStartGrant(h.db, grant())
    vi.spyOn(h.runtime, 'getOrchestrationLaunchRole').mockReturnValue('controller')

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the granted-create receipt this test asserts on.
    const created = resultOf(
      await h.call(
        'orchestration.runCreateGranted',
        { from: COORD, objective: OBJECTIVE, grant: GRANT },
        COORD
      )
    ) as { run: { id: string }; effectsApplied: boolean }

    expect(created.effectsApplied).toBe(true)
    expect(
      h.db.db.prepare('SELECT run_id FROM start_grant_runs WHERE grant_id = ?').get(GRANT)
    ).toMatchObject({ run_id: created.run.id })
  })
})
