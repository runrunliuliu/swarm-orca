import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RoutingDecisionSnapshot } from '../../shared/agent-quota-routing-types'
import { AGENT_QUOTA_HANDLERS } from './agent-quota'

afterEach(() => vi.restoreAllMocks())

const SNAPSHOT: RoutingDecisionSnapshot = {
  schemaVersion: 1,
  decisionId: 'dec_test',
  decidedAt: 1_700_000_000_000,
  mode: 'advisory',
  taskTier: 'standard',
  requiredCapabilities: [],
  selectedCandidateId: 'codex:default',
  rankedCandidates: [
    {
      candidateId: 'codex:default',
      agent: 'codex',
      profile: 'default',
      poolId: 'codex_primary',
      eligible: true,
      skipReasons: [],
      breakdown: {
        costTierScore: 20,
        headroomScore: 30,
        resetUrgencyBonus: 5,
        resetFitBonus: 0,
        taskAffinityScore: 20,
        inFlightPenalty: 3,
        softBudgetOverrunPenalty: 0,
        healthPenalty: 0,
        uncertaintyPenalty: 0,
        totalScore: 72,
        quantizedScore: 72
      },
      summary: 'subscription window with healthy headroom'
    },
    {
      candidateId: 'pi:proxy-codebuddy-intl',
      agent: 'pi',
      profile: 'proxy-codebuddy-intl',
      poolId: 'intl_free_ds',
      eligible: false,
      skipReasons: ['pool_cooldown'],
      breakdown: null,
      summary: 'shared free pool is cooling down'
    }
  ],
  poolSnapshots: {
    codex_primary: {
      poolId: 'codex_primary',
      observedAt: 1_700_000_000_000,
      source: 'live_quota',
      isStale: false,
      primaryWindow: { usedPercent: 42, windowMinutes: 300, resetsAt: null },
      secondaryWindow: null,
      localBudgetUsedPercent: null,
      activeInFlight: 1,
      cooldownUntil: null,
      cooldownReason: null,
      recentErrorCount: 0
    },
    intl_free_ds: {
      poolId: 'intl_free_ds',
      observedAt: 1_700_000_000_000,
      source: 'cooldown_only',
      isStale: false,
      primaryWindow: null,
      secondaryWindow: null,
      localBudgetUsedPercent: null,
      activeInFlight: 0,
      cooldownUntil: 1_700_000_600_000,
      cooldownReason: 'rate_limited',
      recentErrorCount: 2
    }
  }
}

function envelope(result: unknown) {
  return { id: 'request-1', ok: true, result, _meta: { runtimeId: 'runtime-1' } }
}

async function runRecommend(
  flags: [string, string | boolean][] = [],
  options: { json?: boolean; result?: unknown } = {}
): Promise<{ call: ReturnType<typeof vi.fn>; output: string }> {
  const call = vi.fn().mockResolvedValue(envelope(options.result ?? SNAPSHOT))
  const lines: string[] = []
  vi.spyOn(console, 'log').mockImplementation((value: unknown) => {
    lines.push(String(value))
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handler reads only `call`; a real RuntimeClient would resolve runtime metadata and open a socket.
  const client = { call, isRemote: false } as never
  await AGENT_QUOTA_HANDLERS['agent recommend']!({
    client,
    cwd: '/workspace',
    flags: new Map(flags),
    json: options.json ?? false
  })
  return { call, output: lines.join('\n') }
}

describe('orca agent recommend', () => {
  it('calls agent.quota.recommend without params by default', async () => {
    const { call } = await runRecommend()
    expect(call).toHaveBeenCalledExactlyOnceWith('agent.quota.recommend', {})
  })

  it('forwards --task-tier to the RPC params', async () => {
    const { call } = await runRecommend([['task-tier', 'heavy']])
    expect(call).toHaveBeenCalledExactlyOnceWith('agent.quota.recommend', { taskTier: 'heavy' })
  })

  it('rejects a bare --task-tier with no value', async () => {
    await expect(runRecommend([['task-tier', true]])).rejects.toMatchObject({
      code: 'invalid_argument'
    })
  })

  it('prints the ranked candidates with pool state in human mode', async () => {
    const { output } = await runRecommend()
    expect(output).toContain('Top pick: codex:default — score 72')
    expect(output).toContain('advisory · task tier standard · decision dec_test')
    expect(output).toContain('codex_primary — live_quota')
    expect(output).toContain('300m window 42% used')
    expect(output).toContain('intl_free_ds — cooldown_only')
    expect(output).toContain('1. codex:default')
    expect(output).toContain('score 72 — subscription window with healthy headroom')
    expect(output).toContain('2. pi:proxy-codebuddy-intl')
    expect(output).toContain('skipped: pool_cooldown')
  })

  it('prints the runtime envelope as JSON with --json', async () => {
    const { output } = await runRecommend([], { json: true })
    const parsed: unknown = JSON.parse(output)
    expect(parsed).toMatchObject({
      ok: true,
      result: { decisionId: 'dec_test', selectedCandidateId: 'codex:default' }
    })
  })

  it('annotates P0 Rescue candidates with the triggering window and countdown', async () => {
    const resetsAt = SNAPSHOT.decidedAt + 17 * 3_600_000
    const rescueSnapshot: RoutingDecisionSnapshot = {
      ...SNAPSHOT,
      selectedCandidateId: 'antigravity:default',
      rankedCandidates: [
        {
          ...SNAPSHOT.rankedCandidates[0],
          candidateId: 'antigravity:default',
          agent: 'antigravity',
          poolId: 'antigravity_weekly',
          breakdown: {
            ...SNAPSHOT.rankedCandidates[0].breakdown!,
            totalScore: 57,
            quantizedScore: 57
          },
          priority: {
            level: 'P0',
            windowMinutes: 10080,
            resetsAt,
            effectiveRemainingPercent: 37,
            validUntil: SNAPSHOT.decidedAt + 30 * 60_000
          },
          summary: 'subscription · 37% left · 0/2 active'
        },
        SNAPSHOT.rankedCandidates[0]
      ]
    }

    const { output } = await runRecommend([], { result: rescueSnapshot })
    expect(output).toContain(
      'Top pick: antigravity:default — score 57 (P0 Rescue · 7d resets in 17h)'
    )
    expect(output).toContain(
      '1. antigravity:default (antigravity/default, pool antigravity_weekly) — score 57 — P0 Rescue · 7d resets in 17h · subscription · 37% left · 0/2 active'
    )
  })

  it('reports an unconfigured routing service instead of an empty list', async () => {
    const { output } = await runRecommend([], {
      result: {
        schemaVersion: 1,
        decisionId: 'dec_none',
        decidedAt: 1_700_000_000_000,
        mode: 'advisory',
        taskTier: 'standard',
        requiredCapabilities: [],
        selectedCandidateId: null,
        rankedCandidates: [],
        poolSnapshots: {}
      }
    })
    expect(output).toBe('No agent candidates are configured for quota routing.')
  })
})
