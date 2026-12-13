import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ObservedWindowCache } from './observed-window-cache'

const NOW = 1_800_000_000_000

describe('observed-window-cache', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('persists observed windows across reloads and automatically expires past resetsAt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-window-cache-'))
    tempDirs.push(dir)

    const writer = new ObservedWindowCache(dir)
    writer.record(
      'devin_code_plan',
      {
        primaryWindow: { usedPercent: 1, windowMinutes: 1_440, resetsAt: NOW + 60_000 },
        secondaryWindow: { usedPercent: 4, windowMinutes: 10_080, resetsAt: NOW + 120_000 }
      },
      NOW
    )

    const reader = new ObservedWindowCache(dir)
    const active = reader.getActiveRecord('devin_code_plan', NOW + 10_000)
    expect(active?.primaryWindow?.usedPercent).toBe(1)
    expect(active?.secondaryWindow?.usedPercent).toBe(4)

    reader.record('devin_code_plan', { secondaryWindow: active?.secondaryWindow }, NOW + 20_000)
    const merged = new ObservedWindowCache(dir).getActiveRecord('devin_code_plan', NOW + 30_000)
    expect(merged?.primaryWindow?.observedAt).toBe(NOW)
    expect(merged?.secondaryWindow?.observedAt).toBe(NOW + 20_000)

    const primaryExpired = reader.getActiveRecord('devin_code_plan', NOW + 90_000)
    expect(primaryExpired?.primaryWindow).toBeNull()
    expect(primaryExpired?.secondaryWindow?.usedPercent).toBe(4)

    const allExpired = reader.getActiveRecord('devin_code_plan', NOW + 130_000)
    expect(allExpired).toBeNull()
  })

  it('never lets an unlabelled summary displace or re-stamp an explicit window', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-window-cache-'))
    tempDirs.push(dir)
    const cache = new ObservedWindowCache(dir)

    cache.record(
      'devin_code_plan',
      {
        primaryWindow: {
          usedPercent: 50,
          windowMinutes: 1_440,
          resetsAt: NOW + 60_000,
          provenance: 'explicit'
        },
        secondaryWindow: {
          usedPercent: 77,
          windowMinutes: 10_080,
          resetsAt: NOW + 120_000,
          provenance: 'explicit'
        }
      },
      NOW,
      'local|pty-1|sess-1'
    )

    // A banner summary arrives later: same slot, lower trust rank.
    cache.record(
      'devin_code_plan',
      {
        secondaryWindow: {
          usedPercent: 10,
          windowMinutes: 10_080,
          resetsAt: NOW + 300_000,
          provenance: 'summary'
        }
      },
      NOW + 60_000,
      'local|pty-1|sess-1'
    )

    const active = cache.getActiveRecord('devin_code_plan', NOW + 60_000)
    expect(active?.secondaryWindow).toMatchObject({ usedPercent: 77, observedAt: NOW })
    expect(active?.secondarySource).toBe('local|pty-1|sess-1')
  })

  it('keeps per-slot sources so mixed origins cannot form a trusted pair', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-window-cache-'))
    tempDirs.push(dir)
    const cache = new ObservedWindowCache(dir)

    cache.record(
      'devin_code_plan',
      {
        primaryWindow: { usedPercent: 50, windowMinutes: 1_440, resetsAt: NOW + 60_000 }
      },
      NOW,
      'local|pty-1|sess-1'
    )
    cache.record(
      'devin_code_plan',
      {
        secondaryWindow: { usedPercent: 77, windowMinutes: 10_080, resetsAt: NOW + 120_000 }
      },
      NOW + 1_000
    )

    const active = cache.getActiveRecord('devin_code_plan', NOW + 2_000)
    expect(active?.primarySource).toBe('local|pty-1|sess-1')
    expect(active?.secondarySource).toBeUndefined()

    // An unsourced explicit write must not displace the sourced one.
    cache.record(
      'devin_code_plan',
      {
        primaryWindow: { usedPercent: 90, windowMinutes: 1_440, resetsAt: NOW + 60_000 }
      },
      NOW + 3_000
    )
    const kept = cache.getActiveRecord('devin_code_plan', NOW + 4_000)
    expect(kept?.primaryWindow?.usedPercent).toBe(50)
    expect(kept?.primaryWindow?.observedAt).toBe(NOW)
  })

  it('lets a same-rank window from another verified source replace but keeps sources distinct', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-window-cache-'))
    tempDirs.push(dir)
    const cache = new ObservedWindowCache(dir)

    cache.record(
      'devin_code_plan',
      { primaryWindow: { usedPercent: 50, windowMinutes: 1_440, resetsAt: NOW + 60_000 } },
      NOW,
      'local|pty-a|sess-a'
    )
    cache.record(
      'devin_code_plan',
      {
        secondaryWindow: { usedPercent: 77, windowMinutes: 10_080, resetsAt: NOW + 120_000 }
      },
      NOW + 1_000,
      'local|pty-b|sess-b'
    )

    const active = cache.getActiveRecord('devin_code_plan', NOW + 2_000)
    // Both slots trusted but from DIFFERENT sources: the aggregator must see
    // two distinct keys and refuse to call the pair attributed.
    expect(active?.primarySource).toBe('local|pty-a|sess-a')
    expect(active?.secondarySource).toBe('local|pty-b|sess-b')
  })

  it('never persists source keys: a reloaded record stays unattributed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-window-cache-'))
    tempDirs.push(dir)
    const cache = new ObservedWindowCache(dir)

    cache.record(
      'devin_code_plan',
      {
        primaryWindow: { usedPercent: 50, windowMinutes: 1_440, resetsAt: NOW + 60_000 },
        secondaryWindow: { usedPercent: 77, windowMinutes: 10_080, resetsAt: NOW + 120_000 }
      },
      NOW,
      '[null,"pty-1","sess-1"]'
    )

    const reloaded = new ObservedWindowCache(dir).getActiveRecord('devin_code_plan', NOW + 1_000)
    expect(reloaded?.primaryWindow?.usedPercent).toBe(50)
    expect(reloaded?.secondaryWindow?.usedPercent).toBe(77)
    expect(reloaded?.primarySource).toBeUndefined()
    expect(reloaded?.secondarySource).toBeUndefined()
  })
})
