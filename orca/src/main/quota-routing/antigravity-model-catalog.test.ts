import { describe, expect, it, vi } from 'vitest'
import {
  AntigravityModelCatalogResolver,
  parseAntigravityModelsCatalog,
  type AntigravityModelCatalog
} from './antigravity-model-catalog'

const MODELS_OUTPUT = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)'
].join('\n')

describe('parseAntigravityModelsCatalog', () => {
  it('parses TAB-separated slug/label rows and ignores non-TAB lines', () => {
    const catalog = parseAntigravityModelsCatalog(MODELS_OUTPUT)
    expect(catalog?.slugs.has('gemini-4-neon-medium')).toBe(true)
    expect(catalog?.labelToSlug.get('Gemini 4 Neon (Medium)')).toBe('gemini-4-neon-medium')
    expect(catalog?.slugs.has('Fetching available models...')).toBe(false)
  })

  it('drops a label claimed by two slugs so it can never resolve', () => {
    const catalog = parseAntigravityModelsCatalog(
      ['slug-a\tSame Label', 'slug-b\tSame Label', 'slug-c\tUnique'].join('\n')
    )
    expect(catalog?.slugs.has('slug-a')).toBe(true)
    expect(catalog?.labelToSlug.has('Same Label')).toBe(false)
    expect(catalog?.labelToSlug.get('Unique')).toBe('slug-c')
  })

  it('keeps a label when the same slug repeats it', () => {
    const catalog = parseAntigravityModelsCatalog(
      ['slug-a\tSame Label', 'slug-a\tSame Label'].join('\n')
    )
    expect(catalog?.labelToSlug.get('Same Label')).toBe('slug-a')
  })

  it('returns null when no usable rows exist', () => {
    expect(parseAntigravityModelsCatalog('Fetching available models...\n')).toBeNull()
    expect(parseAntigravityModelsCatalog('')).toBeNull()
  })
})

describe('AntigravityModelCatalogResolver', () => {
  const catalog: AntigravityModelCatalog = {
    slugs: new Set(['gemini-4-neon-medium']),
    labelToSlug: new Map([['Gemini 4 Neon (Medium)', 'gemini-4-neon-medium']])
  }

  it('serves the probed catalog after prepare and stays null before it', async () => {
    const resolver = new AntigravityModelCatalogResolver({
      probeModelCatalog: async () => catalog
    })
    expect(resolver.getCatalog()).toBeNull()
    await resolver.prepare()
    expect(resolver.getCatalog()).toBe(catalog)
  })

  it('keeps null and backs off when the probe fails or returns nothing', async () => {
    const probe = vi
      .fn<() => Promise<AntigravityModelCatalog | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(catalog)
    const resolver = new AntigravityModelCatalogResolver({
      probeModelCatalog: probe,
      failureBackoffMs: 60_000
    })
    await resolver.prepare()
    expect(resolver.getCatalog()).toBeNull()
    // Inside the backoff window a second prepare does not re-probe.
    await resolver.prepare()
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('refreshes after the TTL expires', async () => {
    let now = 1_000
    const probe = vi.fn<() => Promise<AntigravityModelCatalog | null>>().mockResolvedValue(catalog)
    const resolver = new AntigravityModelCatalogResolver({
      probeModelCatalog: probe,
      now: () => now,
      catalogTtlMs: 100
    })
    await resolver.prepare()
    await resolver.prepare()
    expect(probe).toHaveBeenCalledTimes(1)
    now += 200
    await resolver.prepare()
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('withholds an expired catalog until a fresh probe succeeds', async () => {
    let now = 1_000
    const probe = vi.fn<() => Promise<AntigravityModelCatalog | null>>().mockResolvedValue(catalog)
    const resolver = new AntigravityModelCatalogResolver({
      probeModelCatalog: probe,
      now: () => now,
      catalogTtlMs: 100,
      failureBackoffMs: 10_000
    })
    await resolver.prepare()
    expect(resolver.getCatalog()).toBe(catalog)
    now += 200
    // Expired: the stale catalog is no longer evidence, even before a refresh.
    expect(resolver.getCatalog()).toBeNull()
    // A failed refresh keeps it null rather than reviving stale evidence.
    probe.mockResolvedValueOnce(null)
    await resolver.prepare()
    expect(resolver.getCatalog()).toBeNull()
  })
})
