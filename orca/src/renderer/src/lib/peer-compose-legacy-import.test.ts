import { describe, expect, it } from 'vitest'
import type { PeerLaunchProfile } from '../../../shared/peer-trial-launch-profile'
import type { PeerComposeOptionsResult } from '../../../shared/peer-compose'
import {
  describeLegacyImport,
  draftFromLegacyLaunchProfile,
  presetLabel
} from './peer-compose-legacy-import'

const PROMPT = 'Optimise the parser.'

function profile(overrides: Partial<PeerLaunchProfile> = {}): PeerLaunchProfile {
  const base: PeerLaunchProfile = {
    schemaVersion: 1,
    profileId: 'old-document',
    plan: {
      trialIdPrefix: 'trial',
      task: { prompt: PROMPT, promptSha256: 'a'.repeat(64) },
      runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.4', effort: 'high' },
      baseline: {
        repo: '/srv/repo',
        baseSha: 'b'.repeat(40),
        scaffoldSha: 'c'.repeat(40)
      },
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
      max: 4,
      teamGrantRef: { path: '/srv/old-team-grant.json', sha256: 'd'.repeat(64) },
      independentGrants: []
    },
    launch: {
      workingDir: '/srv/old-working',
      archiveDir: '/srv/old-archive',
      authorization: { refs: [{ path: '/srv/old-policy.json', sha256: 'e'.repeat(64) }] }
    }
  }
  return { ...base, ...overrides }
}

function policy(
  overrides: Partial<NonNullable<PeerComposeOptionsResult['policy']>> = {}
): NonNullable<PeerComposeOptionsResult['policy']> {
  return {
    policyId: 'host-a',
    archiveRoot: '/srv/archive',
    schedulerInputSchema: 2,
    repos: [
      {
        repoId: 'repo-a',
        repoPath: '/srv/repo',
        workspaceRoot: '/srv/workspaces',
        scaffoldConfigured: true,
        scaffolds: [{ scaffoldId: 'default', label: 'default', sha: 'b'.repeat(40), default: true }]
      }
    ],
    presets: [
      {
        presetId: 'kernel-default',
        label: 'Kernel default',
        runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.4', effort: 'high' },
        peers: { max: 3, suggested: 2 },
        boardSuggested: true,
        durationMinutes: { suggested: 60, max: 240 },
        limits: {
          controllerLimit: 2,
          launchSkewMs: 0,
          startupTimeoutMs: 60_000,
          stopGraceMs: 0,
          evaluatorDrainMs: 0
        },
        budget: { maxSubmissions: 6, maxCostUnits: null },
        evaluator: null,
        selection: { direction: 'minimize', tieBreak: ['earliestAccepted', 'candidateSha256'] }
      }
    ],
    approvedGrants: [{ grantId: 'grant-1' }],
    ...overrides
  }
}

describe('legacy launch profile import', () => {
  it('imports only task intent and says what it did not adopt', () => {
    const result = draftFromLegacyLaunchProfile({ profile: profile(), policy: policy() })
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.draft).toEqual({
      presetId: 'kernel-default',
      repoId: 'repo-a',
      // The ref — not the old commit — is what the host will resolve.
      baseRef: profile().plan.baseline.baseSha,
      prompt: PROMPT,
      boardEnabled: true,
      peers: 3,
      maxWorkers: 3,
      durationMinutes: 60,
      deadlineAt: '2999-01-01T00:00:00.000Z',
      budgetMaxSubmissions: 4,
      taskRecordId: null
    })
    const notes = result.notes.join('\n')
    expect(notes).toContain('Grants, the working directory and the archive directory were not imported')
    expect(notes).toContain('baseSha/scaffoldSha were only what one previous document believed')
    expect(notes).not.toContain('/srv/old-working')
  })

  it('refuses a repo path the host does not approve instead of promoting the old absolute path', () => {
    const result = draftFromLegacyLaunchProfile({
      profile: profile(),
      policy: policy({ repos: [] })
    })
    expect(result.ok).toBe(false)
    if (result.ok) {
      return
    }
    expect(result.gaps.map((gap) => gap.code)).toContain('repo_not_allowed')
    expect(result.gaps[0]?.message).toContain('not promoted into host configuration')
  })

  it('keeps a past deadline visible instead of moving it forward', () => {
    const old = profile({
      plan: {
        ...profile().plan,
        limits: { ...profile().plan.limits, trialDeadlineAt: '2020-01-01T00:00:00Z' }
      }
    })
    const result = draftFromLegacyLaunchProfile({ profile: old, policy: policy() })
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.draft.deadlineAt).toBe('2020-01-01T00:00:00.000Z')
    expect(result.notes.join('\n')).toContain('has passed')
  })

  it('never widens what the importing host allows', () => {
    const wide = profile({
      peers: {
        max: 32,
        teamGrantRef: { path: '/srv/old-team-grant.json', sha256: 'd'.repeat(64) },
        independentGrants: []
      },
      plan: {
        ...profile().plan,
        budget: { maxSubmissions: 10_000 },
        defaultWorkerDurationMs: 10 * 3_600_000
      }
    })
    const result = draftFromLegacyLaunchProfile({ profile: wide, policy: policy() })
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.draft.peers).toBe(3)
    expect(result.draft.maxWorkers).toBe(3)
    expect(result.draft.durationMinutes).toBe(240)
    expect(result.draft.budgetMaxSubmissions).toBe(6)
  })

  it('reports a missing preset as a gap and a multiple-preset host as a note', () => {
    const none = draftFromLegacyLaunchProfile({
      profile: profile(),
      policy: policy({ presets: [] })
    })
    expect(none.ok).toBe(false)
    if (!none.ok) {
      expect(none.gaps.map((gap) => gap.code)).toContain('preset_unknown')
    }
    const two = draftFromLegacyLaunchProfile({
      profile: profile(),
      policy: policy({
        presets: [...policy().presets, { ...policy().presets[0]!, presetId: 'other', label: 'Other' }]
      })
    })
    expect(two.ok).toBe(true)
    if (two.ok) {
      expect(two.notes.join('\n')).toContain('2 presets')
    }
  })

  it('describes the resulting draft in human terms', () => {
    const result = draftFromLegacyLaunchProfile({ profile: profile(), policy: policy() })
    if (!result.ok) {
      throw new Error('expected an importable draft')
    }
    const lines = describeLegacyImport({ profile: profile(), draft: result.draft }).join('\n')
    expect(lines).toContain('Board ON')
    expect(lines).toContain('the host fixes the full commit')
    expect(presetLabel(policy().presets[0]!)).toBe('Kernel default (kernel-default)')
  })
})
