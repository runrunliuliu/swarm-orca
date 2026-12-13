import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Repo } from '../../shared/repo-types'
import { PiUsageStore, initPiUsagePath } from './store'

const FIXTURES = fileURLToPath(new URL('./__fixtures__/sanitized-sessions/', import.meta.url))

const repo: Repo = {
  id: 'repo-1',
  path: '/home/example/work/repo-alpha',
  displayName: 'repo-alpha',
  badgeColor: '#123456',
  addedAt: 0
}

function createStore(): PiUsageStore {
  return new PiUsageStore({ getRepos: () => [repo], getAllWorktreeMeta: () => ({}) })
}

const tempDirs: string[] = []
let previousAgentDir: string | undefined

beforeEach(() => {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR
})

afterEach(() => {
  if (previousAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeUserDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-pi-usage-store-'))
  tempDirs.push(dir)
  initPiUsagePath(dir)
  return dir
}

describe('PiUsageStore', () => {
  it('stays disabled by default and does not scan until enabled', async () => {
    process.env.PI_CODING_AGENT_DIR = join(FIXTURES, 'agent-a')
    makeUserDataDir()
    const store = createStore()

    expect(store.getScanState().enabled).toBe(false)
    await store.refresh(true)

    const snapshot = store.getSnapshot('orca', 'all')
    expect(snapshot.scanState.enabled).toBe(false)
    expect(snapshot.scanState.hasAnyPiData).toBe(false)
    expect(snapshot.summary.sessions).toBe(0)
    expect(snapshot.summary.totalTokens).toBe(0)
    expect(snapshot.summary.costSource).toBe('unknown')
    expect(snapshot.summary.estimatedCostUsd).toBeNull()
  })

  it('scans after an explicit opt-in and persists the choice', async () => {
    process.env.PI_CODING_AGENT_DIR = join(FIXTURES, 'agent-a')
    const userDataDir = makeUserDataDir()
    const store = createStore()

    await store.setEnabled(true)
    await store.refresh(true)

    const summary = await store.getSummary('orca', 'all')
    expect(summary.sessions).toBe(2)
    expect(summary.turns).toBe(5)
    expect(summary.totalTokens).toBe(6100 + 390)
    expect(summary.cacheReadTokens).toBe(2400 + 10)
    expect(summary.cacheWriteTokens).toBe(100 + 50)
    expect(summary.hasAnyPiData).toBe(true)

    const persisted = JSON.parse(readFileSync(join(userDataDir, 'orca-pi-usage.json'), 'utf-8'))
    expect(persisted.scanState.enabled).toBe(true)
  })

  it('keeps an unattributable session out of the orca scope but inside "all"', async () => {
    process.env.PI_CODING_AGENT_DIR = join(FIXTURES, 'agent-cross')
    makeUserDataDir()
    const store = createStore()
    await store.setEnabled(true)
    await store.refresh(true)

    const orca = store.getSnapshot('orca', 'all')
    const all = store.getSnapshot('all', 'all')
    expect(orca.summary.sessions).toBe(1)
    expect(orca.summary.totalTokens).toBe(660)
    expect(all.summary.sessions).toBe(2)
    expect(all.summary.totalTokens).toBe(660 + 55)
    // Not an error: the session was measured, it just has no worktree to belong to.
    expect(all.scanState.lastScanError).toBeNull()
    expect(orca.recentSessions.map((row) => row.sessionId)).toEqual(['sess-beta'])
  })

  it('labels each price state from the turns that carried a price', async () => {
    process.env.PI_CODING_AGENT_DIR = join(FIXTURES, 'agent-cross')
    makeUserDataDir()
    const providerStore = createStore()
    await providerStore.setEnabled(true)
    await providerStore.refresh(true)

    const providerSummary = await providerStore.getSummary('orca', 'all')
    expect(providerSummary.costSource).toBe('provider')
    expect(providerSummary.hasUnpricedModels).toBe(false)
    expect(providerSummary.estimatedCostUsd).toBeCloseTo(0.00011 + 0.00022 + 0.00033, 12)

    process.env.PI_CODING_AGENT_DIR = join(FIXTURES, 'agent-a')
    makeUserDataDir()
    const mixedStore = createStore()
    await mixedStore.setEnabled(true)
    await mixedStore.refresh(true)

    const mixedSummary = await mixedStore.getSummary('orca', 'all')
    expect(mixedSummary.costSource).toBe('mixed')
    expect(mixedSummary.hasUnpricedModels).toBe(true)
    // Only the two priced turns contribute; the unpriced turn's tokens still count.
    expect(mixedSummary.estimatedCostUsd).toBeCloseTo(0.00154 + 0.0024 + 0.0002 + 0.0003, 12)
    const byModel = await mixedStore.getBreakdown('orca', 'all', 'model')
    expect(byModel.map((row) => [row.label, row.costSource]).sort()).toEqual([
      ['example/model-alpha · medium', 'mixed'],
      ['example/model-delta', 'estimated']
    ])
  })

  it('reports unknown, not zero, when no turn carries a price', async () => {
    const agentDir = mkdtempSync(join(tmpdir(), 'orca-pi-usage-priceless-'))
    tempDirs.push(agentDir)
    const groupDir = join(agentDir, 'sessions', '--home-example-work-repo-alpha--')
    mkdirSync(groupDir, { recursive: true })
    writeFileSync(
      join(groupDir, '2026-03-01T00-00-00-000Z_sess-priceless.jsonl'),
      '{"type":"session","version":3,"id":"sess-priceless","timestamp":"2026-03-01T00:00:00.000Z","cwd":"/home/example/work/repo-alpha"}\n' +
        '{"type":"message","id":"p1","parentId":null,"timestamp":"2026-03-01T00:00:05.000Z","message":{"role":"assistant","model":"model-unpriced","usage":{"input":10,"output":5,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":15}}}\n'
    )
    process.env.PI_CODING_AGENT_DIR = agentDir
    makeUserDataDir()
    const store = createStore()
    await store.setEnabled(true)
    await store.refresh(true)

    const summary = await store.getSummary('orca', 'all')
    expect(summary.totalTokens).toBe(15)
    expect(summary.costSource).toBe('unknown')
    expect(summary.estimatedCostUsd).toBeNull()
    expect(summary.hasUnpricedModels).toBe(true)
  })

  it('reloads the persisted projection instead of rescanning from scratch', async () => {
    process.env.PI_CODING_AGENT_DIR = join(FIXTURES, 'agent-a')
    makeUserDataDir()
    const first = createStore()
    await first.setEnabled(true)
    await first.refresh(true)
    const firstTotals = await first.getSummary('orca', 'all')

    const second = createStore()
    expect(second.getScanState().enabled).toBe(true)
    expect(second.getScanState().hasAnyPiData).toBe(true)
    expect(second.getSnapshot('orca', 'all').summary.totalTokens).toBe(firstTotals.totalTokens)
  })

  it('keeps the opt-in but drops a projection written by another schema version', async () => {
    process.env.PI_CODING_AGENT_DIR = join(FIXTURES, 'agent-a')
    const userDataDir = makeUserDataDir()
    const first = createStore()
    await first.setEnabled(true)
    await first.refresh(true)
    expect(first.getScanState().hasAnyPiData).toBe(true)

    // Rewrite the cache the way an older build would have left it.
    const cacheFile = join(userDataDir, 'orca-pi-usage.json')
    const persisted = JSON.parse(readFileSync(cacheFile, 'utf-8'))
    persisted.schemaVersion = 0
    writeFileSync(cacheFile, JSON.stringify(persisted))

    const reloaded = createStore()
    expect(reloaded.getScanState().enabled).toBe(true)
    expect(reloaded.getScanState().hasAnyPiData).toBe(false)
    expect(reloaded.getSnapshot('orca', 'all').summary.sessions).toBe(0)
  })

  it('records a scan failure instead of throwing', async () => {
    const notADirectory = join(makeUserDataDir(), 'agent-file')
    writeFileSync(notADirectory, 'not a directory')
    process.env.PI_CODING_AGENT_DIR = notADirectory
    const store = createStore()
    await store.setEnabled(true)

    await expect(store.refresh(true)).resolves.toBeDefined()
    expect(store.getScanState().lastScanError).toContain('ENOTDIR')
    expect(store.getScanState().enabled).toBe(true)
  })

  it('limits and orders recent sessions', async () => {
    process.env.PI_CODING_AGENT_DIR = join(FIXTURES, 'agent-a')
    makeUserDataDir()
    const store = createStore()
    await store.setEnabled(true)
    await store.refresh(true)

    const rows = await store.getRecentSessions('orca', 'all', 1)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.sessionId).toBe('sess-delta')
    expect(rows[0]?.turns).toBe(2)
    const daily = await store.getDaily('orca', 'all')
    // Day buckets are local (see usage-calendar-range), so this pins the count and the
    // sort order rather than a timezone-dependent date.
    expect(daily).toHaveLength(3)
    expect([...daily].sort((left, right) => left.day.localeCompare(right.day))).toEqual(daily)
  })
})

describe('PiUsageStore: a file it could not read', () => {
  /**
   * W8-3 at the store level: the scan itself succeeds (every other file was read, the failed
   * file's previous projection was kept), so the lifecycle's own `lastScanError` stays null. The
   * store has to surface the file list anyway — otherwise the page shows a clean scan and the
   * user cannot tell why one session stopped moving.
   */
  it('reports the unreadable file, keeps the last result, and clears the error after a clean scan', async () => {
    const agentDir = join(mkdtempSync(join(tmpdir(), 'orca-pi-agent-copy-')), 'agent-copy')
    tempDirs.push(join(agentDir, '..'))
    cpSync(join(FIXTURES, 'agent-a'), agentDir, { recursive: true })
    process.env.PI_CODING_AGENT_DIR = agentDir
    makeUserDataDir()
    const store = createStore()
    await store.setEnabled(true)
    await store.refresh(true)

    const before = store.getSnapshot('orca', 'all')
    expect(before.summary.totalTokens).toBe(6100 + 390)
    expect(store.getScanState().lastScanError).toBeNull()

    const target = join(
      agentDir,
      'sessions',
      '--home-example-work-repo-alpha--',
      '2026-01-05T01-00-00-000Z_sess-alpha.jsonl'
    )
    expect(statSync(target).size).toBeGreaterThan(0)
    chmodSync(target, 0o000)
    // A newer mtime than the cached one, so the scan re-reads instead of reusing its projection.
    const bumped = new Date(Date.now() + 120_000)
    utimesSync(target, bumped, bumped)

    await store.refresh(true)
    const state = store.getScanState()
    expect(state.lastScanError).toContain('could not read 1 pi session file(s)')
    expect(state.lastScanError).toContain('2026-01-05T01-00-00-000Z_sess-alpha.jsonl')
    // The partial result is the previous one, not a smaller number.
    expect(store.getSnapshot('orca', 'all').summary.totalTokens).toBe(6100 + 390)

    chmodSync(target, 0o600)
    await store.refresh(true)
    expect(store.getScanState().lastScanError).toBeNull()
    expect(store.getSnapshot('orca', 'all').summary.totalTokens).toBe(6100 + 390)
  })
})

describe('PiUsageStore: model identity rows (issue #290)', () => {
  it('splits same-name models by provider and keeps the unattributed group', async () => {
    const agentDir = mkdtempSync(join(tmpdir(), 'orca-pi-usage-identity-'))
    tempDirs.push(agentDir)
    const groupDir = join(agentDir, 'sessions', '--home-example-work-repo-alpha--')
    mkdirSync(groupDir, { recursive: true })
    const turn = (id: string, providerField: string, tokens: number): string =>
      `{"type":"message","id":"${id}","parentId":null,"timestamp":"2026-03-02T00:00:0${id.length}.000Z","message":{"role":"assistant",${providerField}"model":"model-x","usage":{"input":${tokens},"output":0,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":${tokens}}}}`
    writeFileSync(
      join(groupDir, '2026-03-02T00-00-00-000Z_sess-identity.jsonl'),
      [
        '{"type":"session","version":3,"id":"sess-identity","timestamp":"2026-03-02T00:00:00.000Z","cwd":"/home/example/work/repo-alpha"}',
        turn('a1', '"provider":"provider-a",', 100),
        turn('b1', '"provider":"provider-b",', 200),
        turn('u1', '', 50),
        ''
      ].join('\n')
    )
    process.env.PI_CODING_AGENT_DIR = agentDir
    makeUserDataDir()
    const store = createStore()
    await store.setEnabled(true)
    await store.refresh(true)

    const rows = await store.getBreakdown('orca', 'all', 'model')
    expect(rows).toHaveLength(3)
    const byProvider = new Map(rows.map((row) => [row.provider ?? null, row]))
    expect(byProvider.get('provider-a')).toMatchObject({
      label: 'provider-a/model-x',
      model: 'model-x',
      totalTokens: 100
    })
    expect(byProvider.get('provider-b')?.totalTokens).toBe(200)
    expect(byProvider.get(null)).toMatchObject({ label: 'model-x', totalTokens: 50 })
    expect(rows.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(350)
    // Session counts use the same identity key as the daily rows.
    expect(rows.every((row) => row.sessions === 1)).toBe(true)
  })
})
