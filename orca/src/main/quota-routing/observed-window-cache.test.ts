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
})
