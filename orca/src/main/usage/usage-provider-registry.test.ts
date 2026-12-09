import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  USAGE_PROVIDER_REGISTRY,
  detectUsageProviders,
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

/**
 * The renderer's `UsageProviderId` union is declared in its own module (it must be usable
 * without importing main code), so nothing links the two at compile time. This reads the
 * renderer source and compares the literal list: if either side gains or loses a provider
 * without the other, this test fails instead of the page silently dropping a source.
 *
 * Source-level on purpose — `config/tsconfig.node.json` lists the renderer leaves a main test
 * may compile, and that config is not in this change's write scope; a resolved import would
 * also drag the renderer's i18n chain into the node project.
 */
function rendererUsageProviderIds(): string[] {
  const source = readFileSync(
    join(process.cwd(), 'src/renderer/src/components/stats/usage-overview-types.ts'),
    'utf8'
  )
  const block = /export const USAGE_PROVIDER_IDS = \[([\s\S]*?)\] as const/.exec(source)
  if (!block) {
    throw new Error('USAGE_PROVIDER_IDS not found in the renderer usage overview types')
  }
  return [...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1])
}

describe('usage provider registry', () => {
  it('keeps the renderer id union in step with this register', () => {
    // The cross-layer nail: same ids, same order. The renderer derives its tabs, overview
    // rows and picker from the catalog, so a provider registered here but missing there would
    // be filtered out silently (`isUsageProviderId` drops unknown ids).
    expect(rendererUsageProviderIds()).toEqual(getUsageProviderIds())
  })

  it('lists every scannable provider once, in display order', () => {
    // The one list the overview, the picker and the detail pages read. Adding a provider
    // means one entry here plus its own `src/main/<provider>-usage/` directory.
    expect(getUsageProviderIds()).toEqual([
      'claude',
      'codex',
      'opencode',
      'muse',
      'pi',
      'antigravity'
    ])
    expect(USAGE_PROVIDER_REGISTRY.filter((provider) => provider.supportsScan).map((p) => p.id)).toEqual(
      getUsageProviderIds()
    )
    // Each entry names the channel its handlers and catalog scan state use; two entries
    // sharing one would read another provider's state.
    const channelPrefixes = USAGE_PROVIDER_REGISTRY.map((provider) => provider.channelPrefix)
    expect(new Set(channelPrefixes).size).toBe(channelPrefixes.length)
    expect(USAGE_PROVIDER_REGISTRY.map((provider) => provider.label)).toEqual([
      'Claude Code',
      'Codex',
      'OpenCode',
      'Muse',
      'pi',
      'Antigravity'
    ])
  })

  it('keeps the design README order: pi first, then Antigravity', () => {
    const ids = getUsageProviderIds()
    // Why an explicit assertion: §P1 fixes "pi first, then Antigravity", so antigravity is
    // appended after pi and never inserted ahead of it.
    expect(ids.indexOf('pi')).toBeLessThan(ids.indexOf('antigravity'))
    expect(ids.at(-1)).toBe('antigravity')
  })

  it('reports every provider detection as one of the three states without throwing', async () => {
    const detections = await detectUsageProviders()
    expect(detections.map((entry) => entry.id)).toEqual(getUsageProviderIds())
    for (const entry of detections) {
      expect(['detected', 'not_detected', 'unknown']).toContain(entry.detection)
    }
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
    await expect(probeSessionRoots([join(root, 'never-installed')])).resolves.toBe(
      'not_detected'
    )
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
    // Nothing was in the part it did read, but "the rest was not read" still forbids "absent".
    await expect(probeSessionRoots([root], { maxDepth: 2 })).resolves.not.toBe('not_detected')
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
