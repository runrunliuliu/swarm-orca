import type { ProviderRateLimits } from '../../shared/rate-limit-types'
import { createEmptyRateLimitState } from '../../shared/rate-limit-state-factory'

export const AUTO_CONFIG = {
  schemaVersion: 1,
  pools: [
    {
      poolId: 'codex_pool',
      label: 'Codex',
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 60,
      rateLimitSource: { provider: 'codex' },
      admission: {
        windows: [
          { windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 },
          { windowMinutes: 10080, userReservePercent: 30, taskBufferPercent: 8 }
        ]
      }
    }
  ],
  candidates: [
    {
      candidateId: 'codex:default',
      agent: 'codex',
      profile: 'default',
      modelId: 'gpt-5.2-codex',
      poolId: 'codex_pool',
      enabled: true,
      allowedTaskTiers: ['light', 'standard', 'heavy'],
      taskAffinity: {}
    }
  ]
}

export function autoLimits(now: number) {
  const codexLimits: ProviderRateLimits = {
    provider: 'codex',
    session: {
      usedPercent: 50,
      windowMinutes: 300,
      resetsAt: now + 3_600_000,
      resetDescription: null
    },
    weekly: {
      usedPercent: 50,
      windowMinutes: 10080,
      resetsAt: now + 86_400_000,
      resetDescription: null
    },
    updatedAt: now,
    error: null,
    status: 'ok'
  }

  return createEmptyRateLimitState({ codex: codexLimits })
}
