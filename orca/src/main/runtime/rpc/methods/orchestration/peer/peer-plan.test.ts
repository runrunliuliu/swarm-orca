import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import { peerTrialPlanSha256 } from '../../../../../../shared/peer-trial-plan-hash'
import {
  assertPeerTrialPlanHash,
  readPeerTrialPlan,
  resolvePeerDirectories,
  resolvePeerTrial
} from './peer-plan'
import { peerPlanFixture } from './peer-bridge.test-fixture'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-peer-plan-'))
  roots.push(root)
  return root
}

function refusal(run: () => unknown): { code: string; data?: unknown } {
  try {
    run()
  } catch (error) {
    if (error instanceof OrchestrationError) {
      return { code: error.code, data: error.data }
    }
    throw error
  }
  throw new Error('expected a refusal, got a result')
}

/**
 * D-level coverage of the plan rules: the closed schema, the pinned prompt and deadline, the member
 * seats, the canonical hash, and the two-directory contract. Nothing here starts a process.
 */
describe('peer trial plan validation', () => {
  it('accepts the fixture plan and resolves the frozen counts', () => {
    const plan = readPeerTrialPlan(peerPlanFixture())
    expect(resolvePeerTrial(plan)).toEqual({
      peers: 3,
      runs: 2,
      worktrees: 3,
      workerLimit: 2,
      controllerLimit: 1,
      controllerCapacity: 1
    })
  })

  it('refuses a plan body with an unknown field rather than stripping it', () => {
    const plan = { ...peerPlanFixture(), token: 'nope' }
    expect(refusal(() => readPeerTrialPlan(plan)).code).toBe(CODES.planInvalid)
  })

  it('refuses a plan schema version this bridge does not speak', () => {
    const plan = { ...peerPlanFixture(), schemaVersion: 3 }
    expect(refusal(() => readPeerTrialPlan(plan)).code).toBe(CODES.schemaUnsupported)
  })

  it('refuses the replaced runtime.profile instead of guessing which field it meant', () => {
    // #169: `profile` was passed as --agent, so it could never also pin a model. The schema is
    // closed, so the old shape is refused before any worktree or terminal exists.
    const plan = { ...peerPlanFixture(), runtime: { cli: 'orca', profile: 'trae' } }
    expect(refusal(() => readPeerTrialPlan(plan)).code).toBe(CODES.planInvalid)
  })

  it('accepts a pinned agent, model, effort and backend variant', () => {
    const plan = {
      ...peerPlanFixture(),
      runtime: {
        cli: 'orca',
        agent: 'trae',
        model: 'gpt-5.6-sol',
        effort: 'high',
        backendVariant: 'max' as const
      }
    }
    expect(readPeerTrialPlan(plan).runtime).toEqual(plan.runtime)
  })

  it('requires a model, so a Worker cannot run the host configuration unpinned', () => {
    for (const runtime of [
      { cli: 'orca', agent: 'trae' },
      { cli: 'orca', agent: 'trae', effort: 'high' }
    ]) {
      expect(refusal(() => readPeerTrialPlan({ ...peerPlanFixture(), runtime })).code).toBe(
        CODES.planInvalid
      )
    }
  })

  it('refuses an option the selected agent cannot carry', () => {
    const cases = [
      { cli: 'orca', agent: 'codex', model: 'gpt-5.3-codex', backendVariant: 'max' },
      { cli: 'orca', agent: 'pi', model: 'provider/model', effort: 'high' }
    ]
    for (const runtime of cases) {
      expect(refusal(() => readPeerTrialPlan({ ...peerPlanFixture(), runtime })).code).toBe(
        CODES.planInvalid
      )
    }
  })

  it('refuses a runtime whose agent is not an agent id', () => {
    const plan = { ...peerPlanFixture(), runtime: { cli: 'orca', agent: 'node /bin/agent' } }
    expect(refusal(() => readPeerTrialPlan(plan)).code).toBe(CODES.planInvalid)
  })

  it('refuses a prompt the plan does not pin', () => {
    const base = peerPlanFixture()
    const plan = { ...base, task: { ...base.task, prompt: 'a different task' } }
    const { code, data } = refusal(() => readPeerTrialPlan(plan))
    expect(code).toBe(CODES.planInvalid)
    expect(JSON.stringify(data)).toContain('task.promptSha256')
  })

  it('refuses a deadline that is not in the future', () => {
    const base = peerPlanFixture()
    const plan = {
      ...base,
      limits: { ...base.limits, trialDeadlineAt: '2020-01-01T00:00:00.000Z' }
    }
    expect(refusal(() => readPeerTrialPlan(plan)).code).toBe(CODES.planInvalid)
  })

  it('refuses two members in one seat and two members with one id', () => {
    const base = peerPlanFixture()
    const shared = base.members[0]!
    expect(
      refusal(() =>
        readPeerTrialPlan({
          ...base,
          members: [shared, { ...base.members[1]!, order: shared.order }]
        })
      ).code
    ).toBe(CODES.planInvalid)
    expect(
      refusal(() =>
        readPeerTrialPlan({
          ...base,
          members: [shared, { ...base.members[1]!, memberId: shared.memberId }]
        })
      ).code
    ).toBe(CODES.planInvalid)
  })

  it('refuses more worker slots than planned peers', () => {
    const base = peerPlanFixture()
    const plan = {
      ...base,
      members: [base.members[0]!],
      limits: { ...base.limits, maxWorkers: 3 }
    }
    expect(refusal(() => readPeerTrialPlan(plan)).code).toBe(CODES.planInvalid)
  })

  it('names a plan hash mismatch instead of launching another plan', () => {
    const plan = readPeerTrialPlan(peerPlanFixture())
    expect(assertPeerTrialPlanHash(plan, peerTrialPlanSha256(plan))).toBe(peerTrialPlanSha256(plan))
    expect(refusal(() => assertPeerTrialPlanHash(plan, 'd'.repeat(64))).code).toBe(
      CODES.planHashMismatch
    )
  })

  it('hashes the canonical plan, so key order is not part of its identity', () => {
    const plan = readPeerTrialPlan(peerPlanFixture())
    const reordered = Object.fromEntries(Object.entries(plan).toReversed())
    expect(peerTrialPlanSha256(reordered)).toBe(peerTrialPlanSha256(plan))
  })

  it('agrees with the shared TS/Python contract fixture on every case', () => {
    // `swarm/examples/peer-trial-contract-v2.json` is the one document both validators read; a
    // divergence here is a wire break, not a test fixture problem.
    const fixturePath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../../../../../../swarm/examples/peer-trial-contract-v2.json'
    )
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
      cases: { name: string; expect: string; code?: string; plan: unknown }[]
    }
    expect(fixture.cases.length).toBeGreaterThanOrEqual(8)
    for (const entry of fixture.cases) {
      if (entry.expect === 'accept') {
        const plan = readPeerTrialPlan(entry.plan)
        // Validation never defaults an optional field into the hashed document.
        expect(peerTrialPlanSha256(plan), entry.name).toBe(peerTrialPlanSha256(entry.plan))
      } else {
        const { code } = refusal(() => readPeerTrialPlan(entry.plan))
        expect(code, entry.name).toBe(entry.code ?? CODES.planInvalid)
      }
    }
  })
})

describe('peer trial directories', () => {
  it('accepts two distinct directories and resolves them', () => {
    const root = tempDir()
    const workingDir = join(root, 'work')
    const archiveDir = join(root, 'archive')
    mkdirSync(workingDir)
    mkdirSync(archiveDir)
    // `resolvePeerDirectories` is documented as `readlink -f`: on macOS `/var` is a symlink to
    // `/private/var`, so the pinned resolution is the realpath, not the raw tmpdir string.
    expect(resolvePeerDirectories(workingDir, archiveDir).workingDir).toBe(realpathSync(workingDir))
  })

  it('refuses a relative path, one directory, and one nested in the other', () => {
    const root = tempDir()
    const workingDir = join(root, 'work')
    mkdirSync(workingDir)
    expect(refusal(() => resolvePeerDirectories('relative/work', join(root, 'archive'))).code).toBe(
      CODES.planInvalid
    )
    expect(refusal(() => resolvePeerDirectories(workingDir, workingDir)).code).toBe(
      CODES.planInvalid
    )
    expect(
      refusal(() => resolvePeerDirectories(workingDir, join(workingDir, 'evidence'))).code
    ).toBe(CODES.planInvalid)
  })

  it('refuses a working directory that is not a directory', () => {
    const root = tempDir()
    expect(
      refusal(() => resolvePeerDirectories(join(root, 'absent'), join(root, 'archive'))).code
    ).toBe(CODES.planInvalid)
  })
})

/**
 * The one `peer-trial-v1` fixture both this file and swarm/tests/core/test_peer_runner_plan.py
 * assert. Pinned for #597/M0 so the optional config sections cannot drift between this bridge and
 * the Python Runner: the same valid documents must be accepted and resolve to the same counts, and
 * the same invalid documents must be refused by both sides. A case plan is `{...base, ...overrides}`
 * (an override replaces that whole top-level section), reduced identically on both sides.
 */
const SharedPlanFixture = z.object({
  schemaVersion: z.literal(1),
  base: z.record(z.string(), z.unknown()),
  cases: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(['valid', 'invalid']),
      overrides: z.record(z.string(), z.unknown()),
      resolved: z.record(z.string(), z.unknown()).optional()
    })
  )
})

describe('shared peer-trial-v1 fixture (swarm reads the same file)', () => {
  const raw: unknown = JSON.parse(
    readFileSync(join(__dirname, '__fixtures__', 'peer-trial-plan-cases.v1.json'), 'utf8')
  )
  const fixture = SharedPlanFixture.parse(raw)
  const valid = fixture.cases.filter((testCase) => testCase.kind === 'valid')
  const invalid = fixture.cases.filter((testCase) => testCase.kind === 'invalid')

  it('has at least one case of each kind', () => {
    expect(valid.length).toBeGreaterThan(0)
    expect(invalid.length).toBeGreaterThan(0)
  })

  it.each(valid)('accepts valid case $id and resolves the pinned counts', (testCase) => {
    const plan = readPeerTrialPlan({ ...fixture.base, ...testCase.overrides })
    expect(resolvePeerTrial(plan)).toEqual(testCase.resolved)
  })

  it.each(invalid)('refuses invalid case $id', (testCase) => {
    expect(refusal(() => readPeerTrialPlan({ ...fixture.base, ...testCase.overrides })).code).toBe(
      CODES.planInvalid
    )
  })
})
