import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  USAGE_PROVIDER_REGISTRY,
  getUsageProviderIds,
  probeSessionRoots
} from './usage-provider-registry'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-provider-registry-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('usage provider registry', () => {
  it('exposes exactly the providers the renderer can display', () => {
    // The Node TypeScript project excludes the renderer's provider list.
    const source = readFileSync(
      new URL('../../renderer/src/components/stats/usage-overview-types.ts', import.meta.url),
      'utf8'
    )
    const list = /export const USAGE_PROVIDER_IDS = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? ''
    const rendererIds = [...list.matchAll(/'([^']+)'/g)].map((match) => match[1])
    expect(getUsageProviderIds().sort()).toEqual(rendererIds.sort())
  })

  it('gives each provider its own IPC prefix', () => {
    const prefixes = USAGE_PROVIDER_REGISTRY.map((provider) => provider.channelPrefix)
    expect(new Set(prefixes).size).toBe(prefixes.length)
  })
})

describe('probeSessionRoots', () => {
  it('detects a log file inside a sharded root', async () => {
    const root = makeTempDir()
    mkdirSync(join(root, '2026', '01', '05'), { recursive: true })
    writeFileSync(join(root, '2026', '01', '05', 'session.jsonl'), '{}\n')
    await expect(probeSessionRoots([root], { maxDepth: 5 })).resolves.toBe('detected')
  })

  it('stops descending at maxDepth so a probe stays cheap', async () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    writeFileSync(join(root, 'a', 'b', 'session.jsonl'), '{}\n')
    await expect(probeSessionRoots([root], { maxDepth: 2 })).resolves.toBe('not_detected')
  })

  it('treats a missing or empty root as not detected', async () => {
    const root = makeTempDir()
    await expect(probeSessionRoots([join(root, 'never-installed')])).resolves.toBe('not_detected')
    await expect(probeSessionRoots([root])).resolves.toBe('not_detected')
  })

  it('reports unknown, never not_detected, when a root cannot be read', async () => {
    const root = makeTempDir()
    const notADirectory = join(root, 'agent-file')
    writeFileSync(notADirectory, 'not a directory')
    await expect(probeSessionRoots([notADirectory])).resolves.toBe('unknown')
    // A mixed answer is still unknown: "could not look" cannot be summarised as "absent".
    await expect(probeSessionRoots([join(root, 'missing'), notADirectory])).resolves.toBe('unknown')
  })

  /**
   * The budget is a cost guard, not evidence: `MAX_PROBED_ENTRIES` caps how many directories one
   * probe may walk. Running out means "I stopped looking", and folding that into `not_detected`
   * told a user with a big history tree that they do not use a CLI they use daily (review M5).
   */
  it('reports unknown, never not_detected, when the probe budget runs out', async () => {
    const root = makeTempDir()
    // The budget counts visited directories, so this tree cannot be exhausted within it.
    for (let index = 0; index < 520; index++) {
      mkdirSync(join(root, `shard-${index}`))
    }
    await expect(probeSessionRoots([root], { maxDepth: 2 })).resolves.toBe('unknown')
  })

  it('still detects a log file it sees before the budget runs out', async () => {
    const root = makeTempDir()
    writeFileSync(join(root, 'session.jsonl'), '{}\n')
    // A top-level candidate is checked before descending, so a huge tree cannot hide it.
    for (let index = 0; index < 520; index++) {
      mkdirSync(join(root, `shard-${index}`))
    }
    await expect(probeSessionRoots([root], { maxDepth: 2 })).resolves.toBe('detected')
  })

  it('honours a file-name pattern for providers that do not log JSONL', async () => {
    const root = makeTempDir()
    writeFileSync(join(root, 'opencode.db'), '')
    writeFileSync(join(root, 'notes.txt'), '')
    await expect(
      probeSessionRoots([root], { fileNamePattern: /^opencode(?:-[A-Za-z0-9_.-]+)?\.db$/ })
    ).resolves.toBe('detected')
    await expect(probeSessionRoots([root], { fileNamePattern: /\.jsonl$/ })).resolves.toBe(
      'not_detected'
    )
  })
})
