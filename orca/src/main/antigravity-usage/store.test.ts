/**
 * The store's read-failure behaviour (W8b-1), tested at the level the IPC layer actually sees.
 *
 * Why a store test and not only the provider test: the provider already keeps a failed database's
 * previous projection, but the *scan state* a user is shown belongs to the store — and the base
 * lifecycle clears `lastScanError` after any scan that did not throw. A partial scan is exactly
 * that, so the store has to surface the database list itself. `src/main/pi-usage/store.test.ts`
 * covers the same three stages for pi; the rule is one rule in two providers.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Repo } from '../../shared/repo-types'
import {
  AntigravityUsageStore,
  getInstalledAntigravityUsageStore,
  initAntigravityUsagePath,
  installAntigravityUsageStore
} from './store'
import { writeAntigravityConversationDatabase } from './__fixtures__/antigravity-usage-sqlite-fixture'

const tempDirs: string[] = []
let previousDataDir: string | undefined

beforeEach(() => {
  previousDataDir = process.env.ANTIGRAVITY_DATA_DIR
})

afterEach(() => {
  if (previousDataDir === undefined) {
    delete process.env.ANTIGRAVITY_DATA_DIR
  } else {
    process.env.ANTIGRAVITY_DATA_DIR = previousDataDir
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-antigravity-store-'))
  tempDirs.push(dir)
  return dir
}

type DataRoot = { root: string; conversationsDir: string }

/** A private agy data root, so the store scans a fixture directory and never the host's. */
function makeDataRoot(): DataRoot {
  const root = makeTempDir()
  const conversationsDir = join(root, 'conversations')
  mkdirSync(conversationsDir, { recursive: true })
  process.env.ANTIGRAVITY_DATA_DIR = root
  return { root, conversationsDir }
}

function makeUserDataDir(): string {
  const dir = makeTempDir()
  initAntigravityUsagePath(dir)
  return dir
}

function repoFor(workspacePath: string): Repo {
  return {
    id: 'repo-1',
    path: workspacePath,
    displayName: 'repo-alpha',
    badgeColor: '#123456',
    addedAt: 0
  }
}

function createStore(repo: Repo): AntigravityUsageStore {
  return new AntigravityUsageStore({
    getRepos: () => [repo],
    getAllWorktreeMeta: () => ({})
  })
}

const WORKSPACE = '/home/example/work/repo-alpha'
const WORKSPACE_URI = `file://${WORKSPACE}`

function writeDatabase(conversationsDir: string, generations: { input: number; output: number }[]) {
  const dbPath = join(conversationsDir, 'conv-read-failure.db')
  writeAntigravityConversationDatabase(dbPath, {
    workspaceUris: [WORKSPACE_URI],
    generations: generations.map((tokens, index) => ({
      index,
      stepIndex: index + 1,
      startedAt: `2026-02-0${index + 1}T10:00:00.000Z`,
      usage: {
        modelEnum: 1532,
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        thinkingOutputTokens: 0,
        responseOutputTokens: tokens.output
      },
      responseModel: 'gemini-4-neon'
    }))
  })
  return dbPath
}

describe('AntigravityUsageStore', () => {
  it('stays disabled by default and does not scan until enabled', async () => {
    const { conversationsDir } = makeDataRoot()
    writeDatabase(conversationsDir, [{ input: 100, output: 10 }])
    makeUserDataDir()
    const store = createStore(repoFor(WORKSPACE))

    expect(store.getScanState().enabled).toBe(false)
    await store.refresh(true)

    const snapshot = store.getSnapshot('orca', 'all')
    expect(snapshot.scanState.enabled).toBe(false)
    expect(snapshot.scanState.hasAnyAntigravityData).toBe(false)
    expect(snapshot.summary.totalTokens).toBe(0)
  })

  /**
   * The three stages the brief asks for: failure → previous result kept *and* visible; success →
   * the report clears. Without the `getScanState` override the middle assertion fails, because a
   * partial scan does not throw and the lifecycle therefore records a clean scan.
   */
  it('reports an unreadable database, keeps the last result, and clears the error after a clean scan', async () => {
    const { conversationsDir } = makeDataRoot()
    const dbPath = writeDatabase(conversationsDir, [{ input: 100, output: 10 }])
    makeUserDataDir()
    const store = createStore(repoFor(WORKSPACE))
    await store.setEnabled(true)
    await store.refresh(true)

    expect(store.getSnapshot('orca', 'all').summary.totalTokens).toBe(110)
    expect(store.getScanState().lastScanError).toBeNull()

    // A database the reader cannot parse, with a different file stat so the scan re-reads it.
    writeFileSync(dbPath, 'not a sqlite database')

    await store.refresh(true)
    const state = store.getScanState()
    expect(state.lastScanError).toContain('could not read 1 Antigravity conversation database(s)')
    expect(state.lastScanError).toContain('conv-read-failure.db')
    // The partial result is the previous one, not a smaller number.
    expect(store.getSnapshot('orca', 'all').summary.totalTokens).toBe(110)

    rmSync(dbPath)
    writeDatabase(conversationsDir, [
      { input: 100, output: 10 },
      { input: 200, output: 20 }
    ])
    await store.refresh(true)
    expect(store.getScanState().lastScanError).toBeNull()
    expect(store.getSnapshot('orca', 'all').summary.totalTokens).toBe(110 + 220)
  })

  it('installs the single store instance the IPC registrar reads back', () => {
    makeDataRoot()
    makeUserDataDir()
    const repo = repoFor(WORKSPACE)
    const installed = installAntigravityUsageStore({
      getRepos: () => [repo],
      getAllWorktreeMeta: () => ({})
    })
    expect(getInstalledAntigravityUsageStore()).toBe(installed)
  })
})
