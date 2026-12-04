import { describe, expect, it } from 'vitest'
import {
  composePeerTrial,
  peerTrialIdempotencyKey,
  peerTrialSelectionIssues,
  type PeerTrialSelection
} from './peer-trial-compose'
import { parsePeerLaunchProfile, type PeerLaunchProfile } from './peer-trial-launch-profile'
import { peerTrialPlanSha256 } from './peer-trial-plan-hash'
import { peerTrialPlanSha256ForClient } from './peer-trial-canonical'

const PROMPT = 'Optimise the parser.'

function profile(overrides: (raw: Record<string, unknown>) => void = () => {}): PeerLaunchProfile {
  const raw: Record<string, unknown> = {
    schemaVersion: 1,
    profileId: 'public-fixture',
    plan: {
      trialIdPrefix: 'trial',
      task: { prompt: PROMPT, promptSha256: peerTrialPromptHash(PROMPT) },
      runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.4', effort: 'high' },
      baseline: { repo: '/srv/repo', baseSha: 'a'.repeat(40), scaffoldSha: 'b'.repeat(40) },
      limits: {
        controllerLimit: 2,
        launchSkewMs: 0,
        startupTimeoutMs: 60_000,
        trialDeadlineAt: '2999-01-01T00:00:00Z',
        stopGraceMs: 0,
        evaluatorDrainMs: 0
      },
      budget: { maxSubmissions: 4 },
      evaluator: null,
      selection: { direction: 'minimize', tieBreak: ['earliestAccepted', 'candidateSha256'] },
      defaultWorkerDurationMs: 3_600_000,
      maxWorkerDurationMs: 7_200_000
    },
    peers: {
      max: 3,
      teamGrantRef: { path: '/srv/grants/team.json', sha256: 'd'.repeat(64) },
      independentGrants: [
        { memberId: 'alpha', grantRef: { path: '/srv/grants/a.json', sha256: '1'.repeat(64) } },
        { memberId: 'beta', grantRef: { path: '/srv/grants/b.json', sha256: '2'.repeat(64) } },
        { memberId: 'gamma', grantRef: { path: '/srv/grants/c.json', sha256: '3'.repeat(64) } }
      ]
    },
    launch: {
      workingDir: '/srv/trial',
      archiveDir: '/srv/trial-archive',
      authorization: { refs: [{ path: '/srv/policy.json', sha256: 'e'.repeat(64) }] }
    }
  }
  overrides(raw)
  const parsed = parsePeerLaunchProfile(raw)
  if (!parsed.ok) {
    throw new Error(JSON.stringify(parsed.issues))
  }
  return parsed.profile
}

function peerTrialPromptHash(prompt: string): string {
  // The profile parser only types the hash; compose never re-derives it, so a stable stand-in is
  // enough here. The equality of the two sha256 implementations is asserted separately below.
  return peerTrialPlanSha256ForClient(prompt)
}

function selection(overrides: Partial<PeerTrialSelection> = {}): PeerTrialSelection {
  return { peers: 3, boardEnabled: true, maxWorkers: 3, durationMinutes: 60, ...overrides }
}

describe('composePeerTrial', () => {
  it('makes a Board ON team one Run under one grant with N members', () => {
    const composed = composePeerTrial({ profile: profile(), selection: selection() })
    expect(composed.ok).toBe(true)
    if (!composed.ok) {
      return
    }
    const { plan, summary } = composed.composition
    expect(plan.board.enabled).toBe(true)
    expect(plan.members.map((member) => member.group)).toEqual(['team', 'team', 'team'])
    expect(new Set(plan.members.map((member) => member.grantRef.path)).size).toBe(1)
    expect(plan.members.map((member) => member.order)).toEqual([0, 1, 2])
    expect(summary.counts).toMatchObject({
      peers: 3,
      runs: 1,
      worktrees: 3,
      workerLimit: 3,
      controllers: 1,
      grants: 1
    })
  })

  it('makes a Board OFF population one Run per peer with its own grant', () => {
    const composed = composePeerTrial({
      profile: profile(),
      selection: selection({ boardEnabled: false, peers: 3, maxWorkers: 2 })
    })
    expect(composed.ok).toBe(true)
    if (!composed.ok) {
      return
    }
    const { plan, summary } = composed.composition
    expect(plan.members.map((member) => member.group)).toEqual(['alpha', 'beta', 'gamma'])
    expect(summary.counts).toMatchObject({
      runs: 3,
      grants: 3,
      workerLimit: 2,
      controllerCapacity: 2
    })
    expect(summary.notes[0]).toContain('Board OFF')
  })

  it('refuses a team that must be scheduled through fewer slots than it has peers', () => {
    const issues = peerTrialSelectionIssues(
      profile(),
      selection({ boardEnabled: true, peers: 3, maxWorkers: 2 })
    )
    expect(issues.map((issue) => issue.field)).toEqual(['maxWorkers'])
    expect(issues[0]?.message).toContain('admitted as a whole')
  })

  it('refuses a cap above the planned population, which the bridge also refuses', () => {
    const issues = peerTrialSelectionIssues(
      profile(),
      selection({ boardEnabled: false, peers: 2, maxWorkers: 3 })
    )
    expect(issues.map((issue) => issue.field)).toEqual(['maxWorkers'])
  })

  it('refuses Board ON when the profile has no team grant', () => {
    const noTeam = profile((raw) => {
      ;(raw.peers as Record<string, unknown>).teamGrantRef = null
    })
    const issues = peerTrialSelectionIssues(noTeam, selection())
    expect(issues.map((issue) => issue.field)).toEqual(['board'])
  })

  it('refuses a population larger than the approved independent grants', () => {
    const twoGrants = profile((raw) => {
      ;(raw.peers as Record<string, unknown>).independentGrants = [
        { memberId: 'alpha', grantRef: { path: '/srv/grants/a.json', sha256: '1'.repeat(64) } },
        { memberId: 'beta', grantRef: { path: '/srv/grants/b.json', sha256: '2'.repeat(64) } }
      ]
    })
    const issues = peerTrialSelectionIssues(
      twoGrants,
      selection({ boardEnabled: false, peers: 3, maxWorkers: 3 })
    )
    expect(issues.map((issue) => issue.field)).toEqual(['peers'])
  })

  it('keeps the profile deadline and refuses one that has already passed', () => {
    const composed = composePeerTrial({ profile: profile(), selection: selection() })
    expect(composed.ok && composed.composition.plan.limits.trialDeadlineAt).toBe(
      '2999-01-01T00:00:00Z'
    )

    // A profile loaded while its window was open stays in memory; the launch clock decides.
    const issues = peerTrialSelectionIssues(
      profile(),
      selection(),
      Date.parse('2999-02-01T00:00:00Z')
    )
    expect(issues.map((issue) => issue.field)).toContain('profile')
    expect(peerTrialSelectionIssues(profile(), selection()).length).toBe(0)
  })

  it('multiplies the chosen minutes into the plan allowance and bounds it', () => {
    const composed = composePeerTrial({
      profile: profile(),
      selection: selection({ peers: 2, maxWorkers: 2, durationMinutes: 90 })
    })
    expect(composed.ok && composed.composition.plan.limits.perWorkerDurationMs).toBe(90 * 60_000)

    const tooLong = peerTrialSelectionIssues(
      profile(),
      selection({ peers: 2, maxWorkers: 2, durationMinutes: 121 })
    )
    expect(tooLong.map((issue) => issue.field)).toEqual(['durationMinutes'])
  })

  it('is deterministic: the same choices produce the same plan hash and idempotency key', () => {
    const first = composePeerTrial({ profile: profile(), selection: selection() })
    const second = composePeerTrial({ profile: profile(), selection: selection() })
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) {
      return
    }
    expect(first.composition.planSha256).toBe(second.composition.planSha256)
    expect(first.composition.idempotencyKey).toBe(second.composition.idempotencyKey)
  })

  it('changes the key when a choice changes the plan', () => {
    const on = composePeerTrial({ profile: profile(), selection: selection() })
    const off = composePeerTrial({
      profile: profile(),
      selection: selection({ boardEnabled: false, maxWorkers: 3 })
    })
    expect(on.ok && off.ok).toBe(true)
    if (!on.ok || !off.ok) {
      return
    }
    expect(on.composition.planSha256).not.toBe(off.composition.planSha256)
    expect(on.composition.idempotencyKey).not.toBe(off.composition.idempotencyKey)
  })

  it('binds the key to the directories as well as the plan', () => {
    expect(peerTrialIdempotencyKey('a'.repeat(64), '/w', '/a')).not.toBe(
      peerTrialIdempotencyKey('a'.repeat(64), '/w', '/b')
    )
  })
})

describe('renderer plan hash parity', () => {
  it('matches the main process hash over the same plan', () => {
    const composed = composePeerTrial({ profile: profile(), selection: selection() })
    expect(composed.ok).toBe(true)
    if (!composed.ok) {
      return
    }
    // The bridge refuses `peer_plan_hash_mismatch` unless these are byte-identical digests.
    expect(composed.composition.planSha256).toBe(peerTrialPlanSha256(composed.composition.plan))
  })
})
