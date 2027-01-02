import { describe, expect, it, vi } from 'vitest'
import type {
  PoolRuntimeSnapshot,
  RankedCandidate,
  RoutingDecisionSnapshot,
  QuotaRoutingStatus
} from '../../../../shared/agent-quota-routing-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import {
  releaseBotLaunchReservation,
  resolveBotAgentLaunchTarget,
  resolveBotLaunchTarget,
  type BotQuotaRoutingClient,
  type BotRecommendedTarget
} from './bot-launch-target'

const NOW = 1_800_000_000_000

function candidate(
  overrides: Partial<RankedCandidate> & { candidateId: string; agent: string }
): RankedCandidate {
  return {
    profile: 'default',
    poolId: `${overrides.agent}_pool`,
    eligible: true,
    skipReasons: [],
    breakdown: null,
    summary: 'subscription · 80% left',
    ...overrides
  }
}

function pool(poolId: string, overrides: Partial<PoolRuntimeSnapshot> = {}): PoolRuntimeSnapshot {
  return {
    poolId,
    observedAt: NOW,
    source: 'live_quota',
    isStale: false,
    primaryWindow: null,
    secondaryWindow: null,
    localBudgetUsedPercent: null,
    activeInFlight: 0,
    cooldownUntil: null,
    cooldownReason: null,
    recentErrorCount: 0,
    ...overrides
  }
}

function decision(args: {
  tier: 'heavy' | 'standard'
  candidates: RankedCandidate[]
  selectedCandidateId?: string | null
  decidedAt?: number
}): RoutingDecisionSnapshot {
  return {
    schemaVersion: 1,
    decisionId: `dec_${args.tier}`,
    decidedAt: args.decidedAt ?? NOW,
    mode: 'advisory',
    taskTier: args.tier,
    requiredCapabilities: [],
    selectedCandidateId:
      args.selectedCandidateId === undefined
        ? (args.candidates[0]?.candidateId ?? null)
        : args.selectedCandidateId,
    rankedCandidates: args.candidates,
    poolSnapshots: Object.fromEntries(
      args.candidates.map((entry) => [entry.poolId, pool(entry.poolId)])
    )
  }
}

function emptyDecision(tier: 'heavy' | 'standard'): RoutingDecisionSnapshot {
  return decision({ tier, candidates: [] })
}

function loadedStatus(): QuotaRoutingStatus {
  return {
    configPath: '/cfg.json',
    configLoaded: true,
    configError: null,
    poolCount: 1,
    candidateCount: 1,
    pools: [],
    candidates: []
  }
}

function missingStatus(): QuotaRoutingStatus {
  return {
    configPath: '/cfg.json',
    configLoaded: false,
    configError: null,
    poolCount: 0,
    candidateCount: 0,
    pools: [],
    candidates: []
  }
}

function qrClient(overrides: {
  decisions?: Partial<Record<'heavy' | 'standard', RoutingDecisionSnapshot>>
  recommendError?: boolean
  status?: QuotaRoutingStatus | null
}): BotQuotaRoutingClient & {
  reserveLaunch: ReturnType<typeof vi.fn>
  releaseLaunch: ReturnType<typeof vi.fn>
  recommend: ReturnType<typeof vi.fn>
} {
  const reserveLaunch = vi.fn(() => Promise.resolve())
  const releaseLaunch = vi.fn(() => Promise.resolve())
  const recommend = vi.fn((options?: { taskTier?: string }) => {
    if (overrides.recommendError) {
      return Promise.reject(new Error('routing unavailable'))
    }
    const tier = options?.taskTier === 'heavy' ? 'heavy' : 'standard'
    const snapshot = overrides.decisions?.[tier]
    return Promise.resolve(snapshot ?? emptyDecision(tier))
  })
  const getStatus =
    overrides.status === null
      ? undefined
      : vi.fn(() => Promise.resolve(overrides.status ?? missingStatus()))
  return {
    recommend,
    reserveLaunch,
    releaseLaunch,
    ...(getStatus ? { getStatus } : {})
  }
}

const DETECTED: TuiAgent[] = ['claude', 'codex', 'gemini']

describe('resolveBotLaunchTarget', () => {
  it('returns the heavy recommendation with model adaptation and reserves the pool', async () => {
    const heavyCandidate = candidate({
      candidateId: 'codex:deep',
      agent: 'codex',
      modelId: 'gpt-5.3-codex'
    })
    const qr = qrClient({
      decisions: { heavy: decision({ tier: 'heavy', candidates: [heavyCandidate] }) },
      status: loadedStatus()
    })

    const target = await resolveBotLaunchTarget({
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })

    expect(target.kind).toBe('recommended')
    if (target.kind !== 'recommended') {
      throw new Error(`expected recommended target, got ${target.kind}`)
    }
    const recommended = target
    expect(recommended.tier).toBe('heavy')
    expect(recommended.agent).toBe('codex')
    expect(recommended.model).toBe('gpt-5.3-codex')
    expect(recommended.poolId).toBe('codex_pool')
    expect(recommended.degradedReason).toBeNull()
    expect(qr.reserveLaunch).toHaveBeenCalledWith('codex_pool', recommended.reservationId)
    expect(qr.recommend).toHaveBeenCalledTimes(1)
    expect(qr.recommend).toHaveBeenCalledWith({ taskTier: 'heavy', mode: 'advisory' })
  })

  it('maps a codex profile alias without modelId to the agent default (no model override)', async () => {
    const qr = qrClient({
      decisions: {
        heavy: decision({
          tier: 'heavy',
          candidates: [candidate({ candidateId: 'codex:toml', agent: 'codex', profile: 'work' })]
        })
      },
      status: loadedStatus()
    })
    const resolved = await resolveBotLaunchTarget({
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    if (resolved.kind !== 'recommended') {
      throw new Error(`expected recommended target, got ${resolved.kind}`)
    }
    const target = resolved
    expect(target.model).toBeNull()
    expect(target.launchModel).toBe('default')
  })

  it('returns unavailable without querying standard when the heavy decision is expired', async () => {
    const expiredHeavy = decision({
      tier: 'heavy',
      decidedAt: NOW - 120_000,
      candidates: [
        candidate({
          candidateId: 'claude:rescue',
          agent: 'claude',
          priority: {
            level: 'P0',
            windowMinutes: 5,
            resetsAt: NOW + 60_000,
            effectiveRemainingPercent: 90,
            validUntil: NOW - 1_000
          }
        })
      ]
    })
    const qr = qrClient({
      decisions: {
        heavy: expiredHeavy,
        standard: decision({
          tier: 'standard',
          candidates: [candidate({ candidateId: 'gemini:pro', agent: 'gemini' })]
        })
      },
      status: loadedStatus()
    })

    const resolved = await resolveBotLaunchTarget({
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })

    expect(resolved.kind).toBe('unavailable')
    if (resolved.kind !== 'unavailable') {
      throw new Error(`expected unavailable target, got ${resolved.kind}`)
    }
    expect(resolved.reason).toBe('routing-unavailable')
    expect(resolved.detail).toBe('heavy recommendation expired')
    expect(qr.recommend).toHaveBeenCalledTimes(1)
    expect(qr.reserveLaunch).not.toHaveBeenCalled()
  })

  it('does not fall through to standard when the heavy decision expires during reservation', async () => {
    const rescuePriority = {
      level: 'P0' as const,
      windowMinutes: 5,
      resetsAt: NOW + 60_000,
      effectiveRemainingPercent: 90,
      validUntil: NOW + 30_000
    }
    const qr = qrClient({
      decisions: {
        heavy: decision({
          tier: 'heavy',
          candidates: [
            candidate({
              candidateId: 'codex:rescue',
              agent: 'codex',
              priority: rescuePriority
            }),
            candidate({
              candidateId: 'gemini:rescue',
              agent: 'gemini',
              priority: rescuePriority
            })
          ]
        }),
        standard: decision({
          tier: 'standard',
          candidates: [candidate({ candidateId: 'claude:pro', agent: 'claude' })]
        })
      },
      status: loadedStatus()
    })
    let currentTime = NOW
    qr.reserveLaunch.mockImplementationOnce(() => {
      currentTime = NOW + 60_000
      return Promise.reject(new Error('pool full'))
    })

    const resolved = await resolveBotLaunchTarget({
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => currentTime
    })

    expect(resolved.kind).toBe('unavailable')
    if (resolved.kind !== 'unavailable') {
      throw new Error(`expected unavailable target, got ${resolved.kind}`)
    }
    expect(resolved.reason).toBe('routing-unavailable')
    expect(resolved.detail).toBe('heavy recommendation expired')
    expect(qr.recommend).toHaveBeenCalledTimes(1)
    expect(qr.reserveLaunch.mock.calls.map(([poolId]) => poolId)).toEqual(['codex_pool'])
  })

  it('returns unavailable without querying standard when heavy has no eligible candidate', async () => {
    const qr = qrClient({
      decisions: {
        heavy: decision({
          tier: 'heavy',
          candidates: [
            candidate({
              candidateId: 'claude:cold',
              agent: 'claude',
              eligible: false,
              skipReasons: ['pool_cooldown']
            })
          ],
          selectedCandidateId: null
        }),
        standard: decision({
          tier: 'standard',
          candidates: [candidate({ candidateId: 'codex:std', agent: 'codex' })]
        })
      },
      status: loadedStatus()
    })
    const resolved = await resolveBotLaunchTarget({
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })

    expect(resolved.kind).toBe('unavailable')
    if (resolved.kind !== 'unavailable') {
      throw new Error(`expected unavailable target, got ${resolved.kind}`)
    }
    expect(resolved.reason).toBe('routing-unavailable')
    expect(resolved.detail).toBe('claude_pool cooldown')
    expect(qr.recommend).toHaveBeenCalledTimes(1)
    expect(qr.reserveLaunch).not.toHaveBeenCalled()
  })

  it('does not substitute an unrouted agent when the only heavy candidate is not installed', async () => {
    const qr = qrClient({
      decisions: {
        heavy: decision({
          tier: 'heavy',
          candidates: [candidate({ candidateId: 'qoder:cli', agent: 'qoder' })]
        })
      },
      status: loadedStatus()
    })
    const target = await resolveBotLaunchTarget({
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    expect(target.kind).toBe('unavailable')
    if (target.kind === 'unavailable') {
      expect(target.reason).toBe('routing-unavailable')
      expect(target.detail).toBe('no launchable heavy agent on this host')
    }
    expect(qr.recommend).toHaveBeenCalledTimes(1)
    expect(qr.reserveLaunch).not.toHaveBeenCalled()
  })

  it('falls back to defaultTuiAgent when quota routing is not configured', async () => {
    const qr = qrClient({ status: missingStatus() })
    const target = await resolveBotLaunchTarget({
      defaultTuiAgent: 'claude',
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    expect(target).toEqual({ kind: 'agent', agent: 'claude' })
  })

  it('falls back to defaultTuiAgent when the routing config fails to load', async () => {
    const qr = qrClient({
      status: { ...missingStatus(), configError: 'invalid yaml' }
    })
    const target = await resolveBotLaunchTarget({
      defaultTuiAgent: 'gemini',
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    expect(target).toEqual({ kind: 'agent', agent: 'gemini' })
  })

  it('falls back to defaultTuiAgent when recommend throws', async () => {
    const qr = qrClient({ recommendError: true, status: missingStatus() })
    const target = await resolveBotLaunchTarget({
      defaultTuiAgent: 'codex',
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    expect(target).toEqual({ kind: 'agent', agent: 'codex' })
  })

  it('falls back to defaultTuiAgent when recommend throws on a configured router', async () => {
    const qr = qrClient({ recommendError: true, status: loadedStatus() })
    const target = await resolveBotLaunchTarget({
      defaultTuiAgent: 'claude',
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    expect(target).toEqual({ kind: 'agent', agent: 'claude' })
    expect(qr.recommend).toHaveBeenCalledTimes(1)
  })

  it('refuses to bypass a pool the router judged cooling down for the default agent', async () => {
    const blocked = candidate({
      candidateId: 'claude:pro',
      agent: 'claude',
      eligible: false,
      skipReasons: ['pool_cooldown']
    })
    const qr = qrClient({
      decisions: {
        heavy: decision({
          tier: 'heavy',
          candidates: [blocked],
          selectedCandidateId: null
        })
      },
      status: loadedStatus()
    })
    const target = await resolveBotLaunchTarget({
      defaultTuiAgent: 'claude',
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    expect(target.kind).toBe('unavailable')
    if (target.kind === 'unavailable') {
      expect(target.reason).toBe('routing-unavailable')
      expect(target.detail).toContain('claude_pool')
    }
  })

  it('does not fall back to an unrouted default agent when heavy routing is configured', async () => {
    const blocked = candidate({
      candidateId: 'codex:pro',
      agent: 'codex',
      eligible: false,
      skipReasons: ['pool_concurrency_full']
    })
    const qr = qrClient({
      decisions: {
        heavy: decision({
          tier: 'heavy',
          candidates: [blocked],
          selectedCandidateId: null
        })
      },
      status: loadedStatus()
    })
    const target = await resolveBotLaunchTarget({
      defaultTuiAgent: 'gemini',
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    expect(target.kind).toBe('unavailable')
    if (target.kind === 'unavailable') {
      expect(target.reason).toBe('routing-unavailable')
      expect(target.detail).toContain('codex_pool')
    }
    expect(qr.recommend).toHaveBeenCalledTimes(1)
  })

  it('falls through to the next ranked candidate when the top pick is not installed', async () => {
    const qr = qrClient({
      decisions: {
        heavy: decision({
          tier: 'heavy',
          candidates: [
            candidate({ candidateId: 'qoder:cli', agent: 'qoder' }),
            candidate({ candidateId: 'gemini:pro', agent: 'gemini' })
          ],
          selectedCandidateId: 'qoder:cli'
        })
      },
      status: loadedStatus()
    })
    const resolved = await resolveBotLaunchTarget({
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    if (resolved.kind !== 'recommended') {
      throw new Error(`expected recommended target, got ${resolved.kind}`)
    }
    expect(resolved.agent).toBe('gemini')
    expect(resolved.candidateId).toBe('gemini:pro')
    expect(qr.reserveLaunch).toHaveBeenCalledWith('gemini_pool', resolved.reservationId)
  })

  it('tries the next candidate when reserveLaunch fails for the first', async () => {
    const qr = qrClient({
      decisions: {
        heavy: decision({
          tier: 'heavy',
          candidates: [
            candidate({ candidateId: 'codex:deep', agent: 'codex' }),
            candidate({ candidateId: 'gemini:pro', agent: 'gemini' })
          ]
        })
      },
      status: loadedStatus()
    })
    qr.reserveLaunch.mockRejectedValueOnce(new Error('pool full'))
    const resolved = await resolveBotLaunchTarget({
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    if (resolved.kind !== 'recommended') {
      throw new Error(`expected recommended target, got ${resolved.kind}`)
    }
    expect(resolved.agent).toBe('gemini')
    expect(qr.reserveLaunch).toHaveBeenCalledTimes(2)
  })

  it('does not return an uninstalled defaultTuiAgent on the fallback path', async () => {
    const qr = qrClient({ status: missingStatus() })
    const target = await resolveBotLaunchTarget({
      defaultTuiAgent: 'qoder',
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })
    // qoder is configured but not detected locally, so the fallback picks the
    // first detected agent in auto-pick order instead of a missing binary.
    expect(target).toEqual({ kind: 'agent', agent: 'claude' })
  })

  it('reports the heavy pool cooldown without consulting standard', async () => {
    const blocked = candidate({
      candidateId: 'claude:heavy',
      agent: 'claude',
      eligible: false,
      skipReasons: ['pool_cooldown']
    })
    const heavy = decision({
      tier: 'heavy',
      candidates: [blocked],
      selectedCandidateId: null
    })
    heavy.poolSnapshots.claude_pool = pool('claude_pool', { cooldownUntil: NOW + 30_000 })
    const qr = qrClient({
      decisions: {
        heavy,
        standard: decision({
          tier: 'standard',
          candidates: [
            candidate({
              candidateId: 'claude:std',
              agent: 'claude',
              eligible: false,
              skipReasons: ['pool_cooldown']
            })
          ],
          selectedCandidateId: null
        })
      },
      status: loadedStatus()
    })
    const target = await resolveBotLaunchTarget({
      detectedAgents: [],
      quotaRouting: qr,
      now: () => NOW
    })
    expect(target.kind).toBe('unavailable')
    if (target.kind === 'unavailable') {
      expect(target.reason).toBe('routing-unavailable')
      expect(target.detail).toBe('claude_pool cooldown 30s')
    }
    expect(qr.recommend).toHaveBeenCalledTimes(1)
  })

  it('reports unavailable when no local TUI agent exists at all', async () => {
    const qr = qrClient({ status: missingStatus() })
    const target = await resolveBotLaunchTarget({
      detectedAgents: [],
      quotaRouting: qr,
      now: () => NOW
    })
    expect(target).toEqual({ kind: 'unavailable', reason: 'no-local-agent', detail: null })
  })

  it('reports unavailable without quota routing when nothing is detected', async () => {
    const target = await resolveBotLaunchTarget({
      detectedAgents: [],
      quotaRouting: null,
      now: () => NOW
    })
    expect(target.kind).toBe('unavailable')
  })
})

describe('releaseBotLaunchReservation', () => {
  it('releases the reservation of a recommended target', async () => {
    const releaseLaunch = vi.fn(() => Promise.resolve())
    const target = {
      kind: 'recommended',
      tier: 'heavy',
      agent: 'codex',
      model: null,
      launchModel: 'default',
      poolId: 'codex_pool',
      candidateId: 'codex:deep',
      candidate: candidate({ candidateId: 'codex:deep', agent: 'codex' }),
      pool: null,
      degradedReason: null,
      reservationId: 'bot_res_1'
    } satisfies BotRecommendedTarget
    releaseBotLaunchReservation(target, { releaseLaunch })
    await Promise.resolve()
    expect(releaseLaunch).toHaveBeenCalledWith('codex_pool', 'bot_res_1')
  })

  it('ignores non-recommended targets', () => {
    const releaseLaunch = vi.fn(() => Promise.resolve())
    releaseBotLaunchReservation({ kind: 'agent', agent: 'claude' }, { releaseLaunch })
    releaseBotLaunchReservation(
      { kind: 'unavailable', reason: 'no-local-agent', detail: null },
      { releaseLaunch }
    )
    expect(releaseLaunch).not.toHaveBeenCalled()
  })
})

describe('resolveBotAgentLaunchTarget', () => {
  it('launches the picked agent on its ranked candidate and reserves the pool', async () => {
    const picked = candidate({
      candidateId: 'gemini:pro',
      agent: 'gemini',
      modelId: 'gemini-3-pro'
    })
    const other = candidate({ candidateId: 'codex:deep', agent: 'codex' })
    const qr = qrClient({
      decisions: {
        heavy: decision({ tier: 'heavy', candidates: [other, picked] }),
        standard: emptyDecision('standard')
      }
    })

    const target = await resolveBotAgentLaunchTarget({
      agent: 'gemini',
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })

    expect(target.kind).toBe('recommended')
    if (target.kind !== 'recommended') {
      throw new Error(`expected recommended target, got ${target.kind}`)
    }
    expect(target.agent).toBe('gemini')
    expect(target.model).toBe('gemini-3-pro')
    expect(qr.reserveLaunch).toHaveBeenCalledWith('gemini_pool', expect.any(String))
  })

  it('still uses a standard candidate for an explicit agent pick when heavy has none', async () => {
    const picked = candidate({
      candidateId: 'gemini:pro',
      agent: 'gemini',
      modelId: 'gemini-3-pro'
    })
    const qr = qrClient({
      decisions: {
        heavy: emptyDecision('heavy'),
        standard: decision({ tier: 'standard', candidates: [picked] })
      },
      status: loadedStatus()
    })

    const target = await resolveBotAgentLaunchTarget({
      agent: 'gemini',
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })

    expect(target.kind).toBe('recommended')
    if (target.kind !== 'recommended') {
      throw new Error(`expected recommended target, got ${target.kind}`)
    }
    expect(target.tier).toBe('standard')
    expect(target.agent).toBe('gemini')
    expect(target.degradedReason).toBe('heavy-no-eligible-candidate')
    expect(qr.recommend).toHaveBeenCalledTimes(2)
  })

  it('still launches the picked agent when its pools are all cooling down', async () => {
    const cooling = candidate({
      candidateId: 'gemini:pro',
      agent: 'gemini',
      eligible: false,
      skipReasons: ['pool_cooldown']
    })
    const qr = qrClient({
      decisions: {
        heavy: decision({ tier: 'heavy', candidates: [cooling] }),
        standard: decision({ tier: 'standard', candidates: [cooling] })
      },
      status: loadedStatus()
    })

    const target = await resolveBotAgentLaunchTarget({
      agent: 'gemini',
      detectedAgents: DETECTED,
      quotaRouting: qr,
      now: () => NOW
    })

    // A manual pick is never vetoed by pool availability the way the routed
    // default-agent path is; it launches on the agent's own defaults.
    expect(target).toEqual({ kind: 'agent', agent: 'gemini' })
    expect(qr.reserveLaunch).not.toHaveBeenCalled()
  })

  it('reports unavailable when the picked agent is not detected locally', async () => {
    const qr = qrClient({})
    const target = await resolveBotAgentLaunchTarget({
      agent: 'gemini',
      detectedAgents: ['claude'],
      quotaRouting: qr,
      now: () => NOW
    })
    expect(target).toEqual({ kind: 'unavailable', reason: 'no-local-agent', detail: null })
    expect(qr.recommend).not.toHaveBeenCalled()
  })

  it('launches on agent defaults when quota routing is absent', async () => {
    const target = await resolveBotAgentLaunchTarget({
      agent: 'claude',
      detectedAgents: DETECTED,
      quotaRouting: null,
      now: () => NOW
    })
    expect(target).toEqual({ kind: 'agent', agent: 'claude' })
  })
})
