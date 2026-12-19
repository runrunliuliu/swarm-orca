import { runProcess } from '../../shared/child-process/run-process'

// Auto-evolve AE-15 pre-launch evidence for Antigravity (issue #324): `agy
// models` prints TAB-separated `<slug>\t<Display Label>` rows (plus
// non-TAB progress lines that carry no evidence). The catalog is cached with
// the same TTL / failure-backoff / bounded-prepare shape as
// DevinAgentModelResolver so a routing read never queues a second probe or
// waits past prepareTimeoutMs. A label claimed by two slugs is dropped from
// labelToSlug — an ambiguous label must never resolve a launch identity.

export type AntigravityModelCatalog = {
  /** Launch slugs `agy --model <slug>` accepts. */
  slugs: ReadonlySet<string>
  /** Display label → slug, only for labels exactly one slug claims. */
  labelToSlug: ReadonlyMap<string, string>
}

const SLUG_RE = /^\S+$/

export function parseAntigravityModelsCatalog(output: string): AntigravityModelCatalog | null {
  const slugs = new Set<string>()
  const labelToSlug = new Map<string, string>()
  const ambiguousLabels = new Set<string>()
  for (const line of output.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab <= 0) {
      continue
    }
    const slug = line.slice(0, tab).trim()
    const label = line.slice(tab + 1).trim()
    if (!SLUG_RE.test(slug) || label === '') {
      continue
    }
    slugs.add(slug)
    if (ambiguousLabels.has(label)) {
      continue
    }
    const existing = labelToSlug.get(label)
    if (existing === undefined) {
      labelToSlug.set(label, slug)
    } else if (existing !== slug) {
      labelToSlug.delete(label)
      ambiguousLabels.add(label)
    }
  }
  return slugs.size > 0 ? { slugs, labelToSlug } : null
}

const DEFAULT_CATALOG_TTL_MS = 30 * 60_000
const DEFAULT_SOFT_REFRESH_RATIO = 0.8
const DEFAULT_FAILURE_BACKOFF_MS = 30_000
const DEFAULT_PREPARE_TIMEOUT_MS = 15_000
const CATALOG_PROBE_TIMEOUT_MS = 20_000
const CATALOG_MAX_OUTPUT_BYTES = 256 * 1024

async function probeAntigravityModelCatalog(): Promise<AntigravityModelCatalog | null> {
  const result = await runProcess({
    program: 'agy',
    args: ['models'],
    timeoutMs: CATALOG_PROBE_TIMEOUT_MS,
    maxOutputBytes: CATALOG_MAX_OUTPUT_BYTES
  })
  if (result.code !== 0) {
    return null
  }
  return parseAntigravityModelsCatalog(result.stdout)
}

export type AntigravityModelCatalogResolverDeps = {
  probeModelCatalog?: () => Promise<AntigravityModelCatalog | null>
  now?: () => number
  catalogTtlMs?: number
  softRefreshMs?: number
  failureBackoffMs?: number
  prepareTimeoutMs?: number
}

/** Bounded, merged-refresh cache over `agy models`. `prepare` awaits at most
 *  one refresh when cold or hard-expired (never rejecting), and triggers a
 *  non-blocking background refresh inside the soft-refresh window while
 *  continuing to serve the valid cached catalog. `getCatalog` returns the
 *  cached catalog within hard TTL and fails closed (`null`) once expired. */
export class AntigravityModelCatalogResolver {
  private readonly probeModelCatalog: () => Promise<AntigravityModelCatalog | null>
  private readonly now: () => number
  private readonly catalogTtlMs: number
  private readonly softRefreshMs: number
  private readonly failureBackoffMs: number
  private readonly prepareTimeoutMs: number

  private catalog: AntigravityModelCatalog | null = null
  private catalogLoadedAt = 0
  private catalogBackoffUntil = 0
  private catalogInFlight: Promise<void> | null = null

  constructor(deps: AntigravityModelCatalogResolverDeps = {}) {
    this.probeModelCatalog = deps.probeModelCatalog ?? probeAntigravityModelCatalog
    this.now = deps.now ?? Date.now
    this.catalogTtlMs = deps.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS
    const defaultSoftRefreshMs = Math.floor(this.catalogTtlMs * DEFAULT_SOFT_REFRESH_RATIO)
    this.softRefreshMs = Math.min(
      Math.max(0, deps.softRefreshMs ?? defaultSoftRefreshMs),
      this.catalogTtlMs
    )
    this.failureBackoffMs = deps.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS
    this.prepareTimeoutMs = deps.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS
  }

  async prepare(): Promise<void> {
    const now = this.now()
    if (this.isHardExpired(now)) {
      await this.awaitBounded(this.startCatalogRefresh(now))
      return
    }
    if (this.isInSoftRefreshWindow(now)) {
      this.startCatalogRefresh(now)
    }
  }

  getCatalog(): AntigravityModelCatalog | null {
    // An expired catalog is not evidence: a removed model must not keep
    // passing launch identity checks from a stale probe. Null until a fresh
    // probe lands again; callers prepare() before reading when it matters.
    if (this.isHardExpired(this.now())) {
      return null
    }
    return this.catalog
  }

  private isHardExpired(now: number): boolean {
    return this.catalog === null || now - this.catalogLoadedAt > this.catalogTtlMs
  }

  private isInSoftRefreshWindow(now: number): boolean {
    return (
      this.catalog !== null &&
      now - this.catalogLoadedAt >= this.softRefreshMs &&
      now - this.catalogLoadedAt <= this.catalogTtlMs
    )
  }

  private startCatalogRefresh(now: number): Promise<void> | null {
    if (this.catalogInFlight !== null || now < this.catalogBackoffUntil) {
      return this.catalogInFlight
    }
    this.catalogInFlight = this.loadCatalog()
    return this.catalogInFlight
  }

  private async loadCatalog(): Promise<void> {
    try {
      const catalog = await this.probeModelCatalog()
      if (catalog === null) {
        throw new Error('antigravity model catalog probe returned no models')
      }
      this.catalog = catalog
      this.catalogLoadedAt = this.now()
      this.catalogBackoffUntil = 0
    } catch {
      this.catalogBackoffUntil = this.now() + this.failureBackoffMs
    } finally {
      this.catalogInFlight = null
    }
  }

  private async awaitBounded(refresh: Promise<void> | null): Promise<void> {
    if (refresh === null) {
      return
    }
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        refresh,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.prepareTimeoutMs)
          timer.unref?.()
        })
      ])
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }
}
