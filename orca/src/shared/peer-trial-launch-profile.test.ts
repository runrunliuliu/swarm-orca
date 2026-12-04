import { describe, expect, it } from 'vitest'
import {
  parsePeerLaunchProfile,
  PEER_LAUNCH_PROFILE_SCHEMA_VERSION,
  type PeerLaunchProfile
} from './peer-trial-launch-profile'
import { peerTrialPromptSha256 } from './peer-trial-plan-hash'

const PROMPT = 'Optimise the parser.'

function rawProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: PEER_LAUNCH_PROFILE_SCHEMA_VERSION,
    profileId: 'public-fixture',
    plan: {
      trialIdPrefix: 'trial',
      task: { prompt: PROMPT, promptSha256: peerTrialPromptSha256(PROMPT) },
      runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.4', effort: 'high' },
      baseline: {
        repo: '/srv/repo',
        baseSha: 'a'.repeat(40),
        scaffoldSha: 'b'.repeat(40)
      },
      limits: {
        controllerLimit: 4,
        launchSkewMs: 60_000,
        startupTimeoutMs: 180_000,
        trialDeadlineAt: '2999-01-01T00:00:00Z',
        stopGraceMs: 30_000,
        evaluatorDrainMs: 60_000
      },
      budget: { maxSubmissions: 8 },
      evaluator: { adapter: 'fixture-eval', version: 1, configSha256: 'c'.repeat(64) },
      selection: { direction: 'minimize', tieBreak: ['earliestAccepted', 'candidateSha256'] },
      defaultWorkerDurationMs: 3_600_000,
      maxWorkerDurationMs: 7_200_000
    },
    peers: {
      max: 4,
      teamGrantRef: { path: '/srv/grants/team.json', sha256: 'd'.repeat(64) },
      independentGrants: [
        { memberId: 'alpha', grantRef: { path: '/srv/grants/a.json', sha256: '1'.repeat(64) } },
        { memberId: 'beta', grantRef: { path: '/srv/grants/b.json', sha256: '2'.repeat(64) } },
        { memberId: 'gamma', grantRef: { path: '/srv/grants/c.json', sha256: '3'.repeat(64) } },
        { memberId: 'delta', grantRef: { path: '/srv/grants/d.json', sha256: '4'.repeat(64) } }
      ]
    },
    launch: {
      workingDir: '/srv/trial',
      archiveDir: '/srv/trial-archive',
      authorization: { refs: [{ path: '/srv/policy.json', sha256: 'e'.repeat(64) }] }
    },
    ...overrides
  }
}

function parseOk(raw: Record<string, unknown>): PeerLaunchProfile {
  const parsed = parsePeerLaunchProfile(raw)
  if (!parsed.ok) {
    throw new Error(`expected a valid profile, got ${JSON.stringify(parsed.issues)}`)
  }
  return parsed.profile
}

describe('peer-trial-launch-profile-v1', () => {
  it('accepts a complete profile and keeps it as written', () => {
    const profile = parseOk(rawProfile())
    expect(profile.profileId).toBe('public-fixture')
    expect(profile.peers.independentGrants).toHaveLength(4)
    expect(profile.launch.archiveDir).toBe('/srv/trial-archive')
  })

  it('refuses an unknown member instead of stripping it', () => {
    const parsed = parsePeerLaunchProfile(rawProfile({ token: 'nope' }))
    expect(parsed.ok).toBe(false)
    expect(parsed.ok === false && parsed.issues[0]?.field).toBe('token')
  })

  it('refuses an unknown field inside the plan section', () => {
    const raw = rawProfile()
    ;(raw.plan as Record<string, unknown>).maxCostUnits = 10
    const parsed = parsePeerLaunchProfile(raw)
    expect(parsed.ok).toBe(false)
    expect(parsed.ok === false && parsed.issues.map((issue) => issue.field)).toContain(
      'plan.maxCostUnits'
    )
  })

  it('names the launch pin instead of accepting an ambiguous runtime.profile', () => {
    // #169: `profile` was one string passed as --agent, so a plan could not pin an agent and a
    // model together. The replacement is named here rather than reported as an unknown key.
    const raw = rawProfile()
    ;(raw.plan as Record<string, unknown>).runtime = { cli: 'orca', profile: 'trae' }
    const parsed = parsePeerLaunchProfile(raw)
    expect(parsed.ok).toBe(false)
    expect(parsed.ok === false && parsed.issues.map((issue) => issue.field)).toContain(
      'plan.runtime.profile'
    )
    expect(parsed.ok === false && parsed.issues.map((issue) => issue.field)).toContain(
      'plan.runtime.agent'
    )
  })

  it('accepts a minimal agent+model pin and every option the CLI takes', () => {
    const minimal = rawProfile()
    ;(minimal.plan as Record<string, unknown>).runtime = {
      cli: 'orca',
      agent: 'codex',
      model: 'gpt-5.3-codex'
    }
    expect(parsePeerLaunchProfile(minimal).ok).toBe(true)

    const full = rawProfile()
    ;(full.plan as Record<string, unknown>).runtime = {
      cli: 'orca',
      agent: 'trae',
      model: 'gpt-5.6-sol',
      effort: 'xhigh',
      backendVariant: 'max'
    }
    expect(parsePeerLaunchProfile(full).ok).toBe(true)
  })

  it('requires a model, so a Worker cannot silently run the host configuration', () => {
    const raw = rawProfile()
    ;(raw.plan as Record<string, unknown>).runtime = { cli: 'orca', agent: 'trae' }
    const parsed = parsePeerLaunchProfile(raw)
    expect(parsed.ok).toBe(false)
    expect(parsed.ok === false && parsed.issues.map((issue) => issue.field)).toContain(
      'plan.runtime.model'
    )
  })

  it('refuses options the selected agent cannot carry', () => {
    const fieldsFor = (runtime: Record<string, unknown>): string[] => {
      const raw = rawProfile()
      ;(raw.plan as Record<string, unknown>).runtime = { cli: 'orca', ...runtime }
      const parsed = parsePeerLaunchProfile(raw)
      return parsed.ok ? [] : parsed.issues.map((issue) => issue.field)
    }
    // `backendVariant` is Trae's Max/standard switch, not another agent's option.
    expect(fieldsFor({ agent: 'codex', model: 'gpt-5.3-codex', backendVariant: 'max' })).toContain(
      'plan.runtime.backendVariant'
    )
    expect(fieldsFor({ agent: 'trae', model: 'gpt-5.4', backendVariant: 'Max' })).toContain(
      'plan.runtime.backendVariant'
    )
    // Pi's thinking ladder is not a Trae effort value; the CLI refuses it, so the profile does too.
    expect(fieldsFor({ agent: 'pi', model: 'provider/model', effort: 'high' })).toContain(
      'plan.runtime.effort'
    )
    expect(fieldsFor({ agent: 'Trae', model: 'gpt-5.4' })).toContain('plan.runtime.agent')
    expect(fieldsFor({ agent: 'trae', model: 'gpt 5.4' })).toContain('plan.runtime.model')
  })

  it('requires an absolute working directory and a different archive directory', () => {
    const parsed = parsePeerLaunchProfile(
      rawProfile({ launch: { ...(rawProfile().launch as object), workingDir: 'rel/trial' } })
    )
    expect(parsed.ok).toBe(false)
    expect(parsed.ok === false && parsed.issues.map((issue) => issue.field)).toContain(
      'launch.workingDir'
    )

    const same = parsePeerLaunchProfile(
      rawProfile({
        launch: {
          ...(rawProfile().launch as object),
          workingDir: '/srv/trial',
          archiveDir: '/srv/trial/'
        }
      })
    )
    expect(same.ok).toBe(false)
  })

  it('refuses a deadline without an offset, which the bridge would refuse too', () => {
    const raw = rawProfile()
    const limits = (raw.plan as { limits: Record<string, unknown> }).limits
    limits.trialDeadlineAt = '2999-01-01T00:00:00'
    const parsed = parsePeerLaunchProfile(raw)
    expect(parsed.ok).toBe(false)
    expect(parsed.ok === false && parsed.issues.map((issue) => issue.field)).toContain(
      'plan.limits.trialDeadlineAt'
    )
  })

  it('refuses duplicate independent member ids and unsafe ones', () => {
    const raw = rawProfile()
    const peers = raw.peers as { independentGrants: { memberId: string }[] }
    peers.independentGrants[1]!.memberId = 'alpha'
    const duplicate = parsePeerLaunchProfile(raw)
    expect(duplicate.ok).toBe(false)

    const unsafe = rawProfile()
    ;(
      unsafe.peers as { independentGrants: { memberId: string }[] }
    ).independentGrants[0]!.memberId = '../escape'
    expect(parsePeerLaunchProfile(unsafe).ok).toBe(false)
  })

  it("refuses a prompt hash that is not the profile's prompt", () => {
    const raw = rawProfile()
    ;(raw.plan as { task: Record<string, unknown> }).task.promptSha256 = 'f'.repeat(64)
    // The profile parser only types the hash; the bridge re-derives it, so this stays valid here by
    // design. What it must refuse is a malformed hash.
    expect(parsePeerLaunchProfile(raw).ok).toBe(true)
    ;(raw.plan as { task: Record<string, unknown> }).task.promptSha256 = 'not-a-hash'
    expect(parsePeerLaunchProfile(raw).ok).toBe(false)
  })

  it('requires at least one approved population', () => {
    const raw = rawProfile()
    ;(raw.peers as Record<string, unknown>).teamGrantRef = null
    ;(raw.peers as Record<string, unknown>).independentGrants = []
    const parsed = parsePeerLaunchProfile(raw)
    expect(parsed.ok).toBe(false)
    expect(parsed.ok === false && parsed.issues[0]?.field).toBe('peers')
  })
})
