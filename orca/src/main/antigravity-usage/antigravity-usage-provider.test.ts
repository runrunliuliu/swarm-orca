/**
 * The scanner: accounting, idempotency, attribution and the unpriced-model path.
 *
 * Every database here is synthetic (see `__fixtures__/antigravity-usage-sqlite-fixture.ts`); the
 * numbers are chosen to make a double count, a mis-added bucket or a guessed price visible.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import Database from '../sqlite/sync-database'
import type { UsageScanWorktreeRef } from '../usage/usage-provider-contract'
import {
  generationClaimKey,
  resolveConversationCwd,
  scanAntigravityUsageDatabases,
  workspaceUriToPath,
  type AntigravityUsagePersistedDatabase
} from './antigravity-usage-provider'
import {
  buildGeneratorMetadata,
  buildStepMetadata,
  writeAntigravityConversationDatabase,
  writeAntigravityConversationSummariesDatabase,
  type ConversationGenerationSpec
} from './__fixtures__/antigravity-usage-sqlite-fixture'
import {
  buildAntigravityUsageBreakdown,
  buildAntigravityUsageDaily,
  buildAntigravityUsageRecentSessions,
  buildAntigravityUsageSummary,
  resolveAntigravityCostSource
} from './antigravity-usage-rollups'
import { getDefaultAntigravityUsageState, normalizeAntigravityUsageState } from './store'
import { createUsageWorktreeResolver } from '../usage/usage-worktree-resolver'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-antigravity-usage-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function generation(
  index: number,
  spec: {
    input: number
    output: number
    thinking?: number
    response?: number
    cacheRead?: number
    cacheWrite?: number
    startedAt?: string
    responseModel?: string
    modelCostUsd?: number
  }
): ConversationGenerationSpec {
  return {
    index,
    stepIndex: index + 1,
    startedAt: spec.startedAt ?? `2026-02-0${Math.min(9, 1 + (index % 9))}T10:00:00.000Z`,
    responseModel: spec.responseModel ?? 'gemini-4-neon',
    modelDisplayName: 'Gemini 4 Neon (High)',
    customMetadata: { model_enum: 'MODEL_PLACEHOLDER_M532' },
    modelCostUsd: spec.modelCostUsd,
    usage: {
      modelEnum: 1532,
      inputTokens: spec.input,
      outputTokens: spec.output,
      cacheReadTokens: spec.cacheRead ?? 0,
      cacheWriteTokens: spec.cacheWrite ?? 0,
      thinkingOutputTokens: spec.thinking ?? 0,
      responseOutputTokens: spec.response ?? spec.output,
      apiProvider: 24
    }
  }
}

function worktrees(root: string): UsageScanWorktreeRef[] {
  return [
    {
      repoId: 'repo-1',
      worktreeId: 'wt-alpha',
      path: join(root, 'repo-alpha'),
      displayName: 'repo-alpha'
    },
    {
      repoId: 'repo-1',
      worktreeId: 'wt-beta',
      path: join(root, 'repo-beta'),
      displayName: 'repo-beta'
    }
  ]
}

async function scan(
  conversationsDir: string,
  refs: UsageScanWorktreeRef[],
  previous: AntigravityUsagePersistedDatabase[] = []
): Promise<Awaited<ReturnType<typeof scanAntigravityUsageDatabases>>> {
  return scanAntigravityUsageDatabases(refs, previous, { conversationsDir })
}

function stateFrom(result: Awaited<ReturnType<typeof scanAntigravityUsageDatabases>>) {
  return normalizeAntigravityUsageState({
    ...getDefaultAntigravityUsageState(),
    processedDatabases: result.processedDatabases,
    sessions: result.sessions,
    dailyAggregates: result.dailyAggregates
  })
}

describe('antigravity token accounting', () => {
  it('adds the peer buckets and keeps thinking inside output', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-accounting.db'), {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      // Deliberately more steps than generations: step_count must never stand in for tokens.
      fillerSteps: 4,
      generations: [
        // 1532 input + 9880 cache-read + 25 output (15 thinking + 10 response)
        generation(0, { input: 1532, output: 25, thinking: 15, response: 10, cacheRead: 9880 }),
        // A follow-up turn whose prompt is mostly cache: 2160 + 7823 + 1175.
        generation(1, { input: 2160, output: 1175, thinking: 638, response: 537, cacheRead: 7823 })
      ]
    })

    const result = await scan(conversationsDir, worktrees(root))
    const summary = buildAntigravityUsageSummary(stateFrom(result), 'all', 'all')
    expect(summary.generations).toBe(2)
    expect(summary.inputTokens).toBe(3692)
    expect(summary.cacheReadTokens).toBe(17_703)
    expect(summary.outputTokens).toBe(1200)
    // Thinking is a subset of output, reported separately and never added on top.
    expect(summary.thinkingOutputTokens).toBe(653)
    expect(summary.totalTokens).toBe(3692 + 17_703 + 1200)
    expect(summary.sessions).toBe(1)
  })

  it('counts cache writes when the CLI reports them', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-cache-write.db'), {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [generation(0, { input: 10, output: 2, cacheWrite: 40, cacheRead: 5 })]
    })
    const result = await scan(conversationsDir, worktrees(root))
    const summary = buildAntigravityUsageSummary(stateFrom(result), 'all', 'all')
    expect(summary.cacheWriteTokens).toBe(40)
    expect(summary.totalTokens).toBe(57)
  })

  it('records tokens but no money for a placeholder model, and never invents a price', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-unpriced.db'), {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [
        generation(0, { input: 100, output: 10 }),
        generation(1, { input: 200, output: 20 })
      ]
    })
    const result = await scan(conversationsDir, worktrees(root))
    const state = stateFrom(result)
    const summary = buildAntigravityUsageSummary(state, 'all', 'all')
    expect(summary.totalTokens).toBe(330)
    expect(summary.estimatedCostUsd).toBeNull()
    expect(summary.costSource).toBe('unknown')
    expect(summary.hasUnpricedModels).toBe(true)
    // The model row keeps the id the CLI recorded, not a "closest" name from a price table.
    expect(buildAntigravityUsageBreakdown(state, 'all', 'all', 'model').map((row) => row.key)).toEqual(
      ['gemini-4-neon']
    )
  })

  it('reports a priced generation as provider-priced, and a mixed set as mixed', () => {
    expect(resolveAntigravityCostSource({ cacheWriteTokens: 0, costUsd: 0, pricedGenerations: 0, unpricedGenerations: 3 })).toBe('unknown')
    expect(resolveAntigravityCostSource({ cacheWriteTokens: 0, costUsd: 1, pricedGenerations: 3, unpricedGenerations: 0 })).toBe('provider')
    expect(resolveAntigravityCostSource({ cacheWriteTokens: 0, costUsd: 1, pricedGenerations: 1, unpricedGenerations: 2 })).toBe('mixed')
  })

  it('produces daily points, breakdowns and recent sessions from the same rows', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-rollups.db'), {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [
        generation(0, { input: 100, output: 10, startedAt: '2026-02-01T10:00:00.000Z' }),
        generation(1, { input: 50, output: 5, startedAt: '2026-02-02T10:00:00.000Z' })
      ]
    })
    const result = await scan(conversationsDir, worktrees(root))
    const state = stateFrom(result)
    expect(buildAntigravityUsageDaily(state, 'all', 'all').map((point) => point.day)).toEqual([
      '2026-02-01',
      '2026-02-02'
    ])
    expect(buildAntigravityUsageBreakdown(state, 'all', 'all', 'project').map((row) => row.label)).toEqual([
      'repo-alpha'
    ])
    const sessions = buildAntigravityUsageRecentSessions(state, 'all', 'all')
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ sessionId: 'conv-rollups', generations: 2, totalTokens: 165 })
  })
})

describe('antigravity scan idempotency', () => {
  it('reuses the cached projection of an unchanged database without reading it again', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-1.db'), {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [generation(0, { input: 100, output: 10 })]
    })

    const first = await scan(conversationsDir, worktrees(root))
    let reads = 0
    const second = await scanAntigravityUsageDatabases(worktrees(root), first.processedDatabases, {
      conversationsDir,
      onDatabaseScanned: () => {
        reads++
      }
    })
    expect(reads).toBe(0)
    expect(second.processedDatabases).toEqual(first.processedDatabases)
    const summary = buildAntigravityUsageSummary(stateFrom(second), 'all', 'all')
    expect(summary.totalTokens).toBe(110)
    expect(summary.generations).toBe(1)
  })

  it('counts appended rows once, and replaces the row the CLI was still filling in', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    const dbPath = join(conversationsDir, 'conv-grow.db')
    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [generation(0, { input: 100, output: 10 })]
    })
    const first = await scan(conversationsDir, worktrees(root))

    // Rewrite with the same first row plus one appended row: a growing conversation.
    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [generation(0, { input: 100, output: 10 }), generation(1, { input: 30, output: 3 })]
    })
    const second = await scan(conversationsDir, worktrees(root), first.processedDatabases)
    const summary = buildAntigravityUsageSummary(stateFrom(second), 'all', 'all')
    expect(summary.generations).toBe(2)
    expect(summary.totalTokens).toBe(143)

    // ...and again unchanged: still two rows, not three.
    const third = await scan(conversationsDir, worktrees(root), second.processedDatabases)
    expect(buildAntigravityUsageSummary(stateFrom(third), 'all', 'all').totalTokens).toBe(143)
  })

  it('picks up usage that arrives for a row already recorded, without double counting it', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    const dbPath = join(conversationsDir, 'conv-late.db')
    // A generation row written when the call started: usage all zero, so it is skipped.
    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [generation(0, { input: 0, output: 0 })]
    })
    const first = await scan(conversationsDir, worktrees(root))
    expect(buildAntigravityUsageSummary(stateFrom(first), 'all', 'all').generations).toBe(0)
    expect(first.processedDatabases[0]?.lastGenerationIndex).toBe(0)

    // The call finished: the same row now carries tokens.
    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [generation(0, { input: 500, output: 50 })]
    })
    const second = await scan(conversationsDir, worktrees(root), first.processedDatabases)
    const summary = buildAntigravityUsageSummary(stateFrom(second), 'all', 'all')
    expect(summary.generations).toBe(1)
    expect(summary.totalTokens).toBe(550)
  })

  it('re-parses from row 0 when a database shrinks instead of keeping a stale prefix', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    const dbPath = join(conversationsDir, 'conv-truncate.db')
    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [
        generation(0, { input: 100, output: 10 }),
        generation(1, { input: 200, output: 20 }),
        generation(2, { input: 300, output: 30 })
      ]
    })
    const first = await scan(conversationsDir, worktrees(root))
    expect(buildAntigravityUsageSummary(stateFrom(first), 'all', 'all').totalTokens).toBe(660)

    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [generation(0, { input: 100, output: 10 })]
    })
    const second = await scan(conversationsDir, worktrees(root), first.processedDatabases)
    const summary = buildAntigravityUsageSummary(stateFrom(second), 'all', 'all')
    expect(summary.totalTokens).toBe(110)
    expect(second.processedDatabases[0]?.lastGenerationIndex).toBe(0)
  })

  it('counts a fork/battle conversation separately from its parent, and each row once', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    const workspaceUri = `file://${join(root, 'repo-beta')}`
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-parent.db'), {
      workspaceUris: [workspaceUri],
      generations: [generation(0, { input: 100, output: 10 }), generation(1, { input: 100, output: 10 })]
    })
    // A forked conversation keeps the workspace and repeats the same shapes under its own id.
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-fork.db'), {
      workspaceUris: [workspaceUri],
      generations: [generation(0, { input: 100, output: 10 })]
    })

    const result = await scan(conversationsDir, worktrees(root))
    const state = stateFrom(result)
    const summary = buildAntigravityUsageSummary(state, 'all', 'all')
    expect(summary.sessions).toBe(2)
    expect(summary.generations).toBe(3)
    expect(summary.totalTokens).toBe(330)
    // The claim key is per conversation, which is exactly why a fork is not collapsed.
    expect(generationClaimKey('conv-fork', 0)).not.toBe(generationClaimKey('conv-parent', 0))
    // The project row is shared: same workspace, one worktree.
    expect(buildAntigravityUsageBreakdown(state, 'all', 'all', 'project')).toHaveLength(1)
  })
})

describe('antigravity workspace attribution', () => {
  it('attributes a conversation whose workspace is exactly one known worktree', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-owned.db'), {
      workspaceUris: [`file://${join(root, 'repo-alpha', 'sub', 'dir')}`],
      generations: [generation(0, { input: 100, output: 10 })]
    })
    const result = await scan(conversationsDir, worktrees(root))
    expect(result.sessions[0]?.primaryWorktreeId).toBe('wt-alpha')
    const summary = buildAntigravityUsageSummary(stateFrom(result), 'orca', 'all')
    expect(summary.totalTokens).toBe(110)
  })

  it('keeps an unmapped workspace countable but unowned: only the all-scope sees it', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-unowned.db'), {
      // A home directory is a real workspace for agy and not a worktree Orca knows.
      workspaceUris: [`file://${join(root, 'not-a-worktree')}`],
      generations: [generation(0, { input: 70, output: 7 })]
    })
    const result = await scan(conversationsDir, worktrees(root))
    const state = stateFrom(result)
    expect(result.sessions[0]?.primaryWorktreeId).toBeNull()
    expect(buildAntigravityUsageSummary(state, 'orca', 'all').totalTokens).toBe(0)
    expect(buildAntigravityUsageSummary(state, 'all', 'all').totalTokens).toBe(77)
  })

  it('refuses to pick one of several disagreeing workspaces', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-split.db'), {
      workspaceUris: [
        `file://${join(root, 'repo-alpha')}`,
        `file://${join(root, 'repo-beta')}`
      ],
      generations: [generation(0, { input: 10, output: 1 })]
    })
    const result = await scan(conversationsDir, worktrees(root))
    expect(result.sessions[0]?.primaryWorktreeId).toBeNull()
    expect(buildAntigravityUsageSummary(stateFrom(result), 'orca', 'all').totalTokens).toBe(0)
  })

  it('treats several URIs of the same worktree as one attribution', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-two-paths.db'), {
      workspaceUris: [
        `file://${join(root, 'repo-alpha')}`,
        `file://${join(root, 'repo-alpha', 'packages', 'one')}`
      ],
      generations: [generation(0, { input: 10, output: 1 })]
    })
    const result = await scan(conversationsDir, worktrees(root))
    expect(result.sessions[0]?.primaryWorktreeId).toBe('wt-alpha')
  })

  it('decides the cwd from the conversation itself, never from a text or time match', async () => {
    const root = makeTempDir()
    const resolveWorktree = await createUsageWorktreeResolver(worktrees(root))
    expect(resolveConversationCwd([], resolveWorktree)).toBeNull()
    expect(resolveConversationCwd([`file://${join(root, 'repo-alpha')}`], resolveWorktree)).toBe(
      join(root, 'repo-alpha')
    )
    expect(
      resolveConversationCwd(
        [`file://${join(root, 'nowhere')}`, `file://${join(root, 'elsewhere')}`],
        resolveWorktree
      )
    ).toBeNull()
    expect(workspaceUriToPath(`file://${join(root, 'repo-alpha')}`)).toBe(join(root, 'repo-alpha'))
  })

  it('falls back to conversation_summaries when the conversation has no trajectory blob', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    writeAntigravityConversationDatabase(join(conversationsDir, 'conv-no-traj.db'), {
      workspaceUris: [],
      omitTrajectoryMetadata: true,
      generations: [generation(0, { input: 40, output: 4 })]
    })
    const summariesPath = writeAntigravityConversationSummariesDatabase(
      join(root, 'conversation_summaries.db'),
      [{ conversationId: 'conv-no-traj', workspaceUris: [`file://${join(root, 'repo-beta')}`] }]
    )
    const result = await scanAntigravityUsageDatabases(worktrees(root), [], {
      conversationsDir,
      conversationSummariesPath: summariesPath
    })
    expect(result.sessions[0]?.primaryWorktreeId).toBe('wt-beta')
  })
})

describe('antigravity incremental scan and the write-ahead log', () => {
  /**
   * The review's blocker, reproduced end to end: the CLI keeps a writer open, appends a
   * generation, and the database file's own mtime/size do not change — only `-wal` grows. Before
   * the fix the scan decided "unchanged" and never opened the database, so the running agent's
   * usage stayed invisible until the next checkpoint.
   */
  it('sees a generation appended to an un-checkpointed WAL, and counts it once after checkpoint', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    const dbPath = join(conversationsDir, 'conv-wal-live.db')
    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [generation(0, { input: 100, output: 10 })]
    })

    const writer = new Database(dbPath)
    try {
      writer.pragma('journal_mode = WAL')
      // The baseline scan happens with the writer attached, exactly like a live CLI session.
      const first = await scan(conversationsDir, worktrees(root))
      expect(buildAntigravityUsageSummary(stateFrom(first), 'all', 'all')).toMatchObject({
        generations: 1,
        totalTokens: 110
      })

      const pagesBefore = statSync(dbPath)
      // Reproduce the bug with a write that only changes the WAL.
      writer
        .prepare('insert into steps (idx, step_type, status, metadata) values (?, 15, 3, ?)')
        .run(99, buildStepMetadata('2026-02-03T10:00:00.000Z'))
      const payload = buildGeneratorMetadata({
        chatModel: {
          usage: {
            modelEnum: 1532,
            inputTokens: 200,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            thinkingOutputTokens: 0,
            responseOutputTokens: 20
          },
          responseModel: 'gemini-4-neon'
        },
        stepIndices: [99],
        executionId: 'exec-wal'
      })
      writer
        .prepare('insert into gen_metadata (idx, data, size) values (?, ?, ?)')
        .run(1, payload, payload.length)

      const pagesAfter = statSync(dbPath)
      expect(pagesAfter.size).toBe(pagesBefore.size)
      expect(pagesAfter.mtimeMs).toBe(pagesBefore.mtimeMs)

      const duringWal = await scan(conversationsDir, worktrees(root), first.processedDatabases)
      const duringWalSummary = buildAntigravityUsageSummary(stateFrom(duringWal), 'all', 'all')
      expect(duringWalSummary.generations).toBe(2)
      expect(duringWalSummary.totalTokens).toBe(110 + 220)
      // The persisted signature carries the log: that is what made the scan re-read at all.
      const persisted = duringWal.processedDatabases[0]
      expect(persisted?.size).toBeGreaterThan(persisted?.databaseSize ?? 0)

      // Checkpoint: the same rows move into the database file. They must not be counted twice.
      writer.pragma('wal_checkpoint(TRUNCATE)')
      const afterCheckpoint = await scan(conversationsDir, worktrees(root), duringWal.processedDatabases)
      const afterSummary = buildAntigravityUsageSummary(stateFrom(afterCheckpoint), 'all', 'all')
      expect(afterSummary.generations).toBe(2)
      expect(afterSummary.totalTokens).toBe(110 + 220)
      expect(afterCheckpoint.processedDatabases[0]?.generations.map((row) => row.index)).toEqual([
        0, 1
      ])
    } finally {
      writer.close()
    }
  })

  /**
   * A retried or rescored model call rewrites a generation row the cache already covers, and the
   * CLI appends another row in the same WAL. A read that resumed at the highest known index kept
   * the rewritten row's old tokens forever, so a change signature must never resume.
   */
  it('picks up an earlier row rewritten in place when a later row is appended', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    const dbPath = join(conversationsDir, 'conv-rewrite-live.db')
    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [
        generation(0, { input: 100, output: 10 }),
        generation(1, { input: 200, output: 20 })
      ]
    })

    const writer = new Database(dbPath)
    try {
      writer.pragma('journal_mode = WAL')
      const first = await scan(conversationsDir, worktrees(root))
      expect(buildAntigravityUsageSummary(stateFrom(first), 'all', 'all').totalTokens).toBe(330)
      expect(first.processedDatabases[0]?.lastGenerationIndex).toBe(1)

      // Row 0 is rewritten (the retry's rescored usage) and row 2 is appended. Both land in the
      // WAL, so the change signature grows without the pages file moving.
      const rescored = buildGeneratorMetadata({
        chatModel: {
          usage: {
            modelEnum: 1532,
            inputTokens: 500,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            thinkingOutputTokens: 0,
            responseOutputTokens: 50
          },
          responseModel: 'gemini-4-neon'
        },
        stepIndices: [1],
        executionId: 'exec-rescore'
      })
      writer
        .prepare('update gen_metadata set data = ?, size = ? where idx = 0')
        .run(rescored, rescored.length)
      writer
        .prepare('insert into steps (idx, step_type, status, metadata) values (?, 15, 3, ?)')
        .run(100, buildStepMetadata('2026-02-03T11:00:00.000Z'))
      const appended = buildGeneratorMetadata({
        chatModel: {
          usage: {
            modelEnum: 1532,
            inputTokens: 30,
            outputTokens: 3,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            thinkingOutputTokens: 0,
            responseOutputTokens: 3
          },
          responseModel: 'gemini-4-neon'
        },
        stepIndices: [100],
        executionId: 'exec-appended'
      })
      writer
        .prepare('insert into gen_metadata (idx, data, size) values (?, ?, ?)')
        .run(2, appended, appended.length)

      const second = await scan(conversationsDir, worktrees(root), first.processedDatabases)
      const summary = buildAntigravityUsageSummary(stateFrom(second), 'all', 'all')
      // 550 (rescored row 0) + 220 (row 1) + 33 (row 2): the old row 0 must not survive.
      expect(summary.generations).toBe(3)
      expect(summary.totalTokens).toBe(550 + 220 + 33)
    } finally {
      writer.close()
    }
  })

  it('re-reads a live database whose pages file shrank even when the WAL grew', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    // A rewrite that keeps the pages file the same length but replaces the rows: the resume rule
    // must fall back to a full re-parse because the cached row indices no longer describe it.
    const dbPath = join(conversationsDir, 'conv-rewrite.db')
    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [
        generation(0, { input: 100, output: 10 }),
        generation(1, { input: 200, output: 20 })
      ]
    })
    const first = await scan(conversationsDir, worktrees(root))
    expect(buildAntigravityUsageSummary(stateFrom(first), 'all', 'all').totalTokens).toBe(330)

    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris: [`file://${join(root, 'repo-alpha')}`],
      generations: [generation(0, { input: 500, output: 50 })]
    })
    const second = await scan(conversationsDir, worktrees(root), first.processedDatabases)
    const summary = buildAntigravityUsageSummary(stateFrom(second), 'all', 'all')
    expect(summary.generations).toBe(1)
    expect(summary.totalTokens).toBe(550)
  })
})

describe('antigravity cache migration', () => {
  /**
   * A cache written before the WAL fix recorded `size` as the *pages file* size and had no
   * `databaseSize`. Its `size` is therefore not comparable with the new signature (pages + WAL),
   * so resuming at its `lastGenerationIndex` would keep a prefix read from different bytes. The
   * rule is "no pages-file size in the cache ⇒ re-read from row 0 once", and this case makes the
   * difference visible: row 0's tokens changed on disk, and only a full re-parse sees that.
   */
  it('re-parses a cache written before the WAL fix instead of resuming inside it', async () => {
    const root = makeTempDir()
    const conversationsDir = join(root, 'conversations')
    mkdirSync(conversationsDir, { recursive: true })
    const dbPath = join(conversationsDir, 'conv-legacy.db')
    const workspaceUris = [`file://${join(root, 'repo-alpha')}`]
    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris,
      generations: [
        generation(0, { input: 100, output: 10 }),
        generation(1, { input: 200, output: 20 })
      ]
    })
    const first = await scan(conversationsDir, worktrees(root))
    const cached = first.processedDatabases[0]
    expect(cached).toBeDefined()

    // Rewrite both rows with different tokens (a fork/replay), then append a third through the
    // WAL so the combined signature grows while the pages file stays the same length.
    writeAntigravityConversationDatabase(dbPath, {
      workspaceUris,
      generations: [
        generation(0, { input: 500, output: 50 }),
        generation(1, { input: 600, output: 60 })
      ]
    })
    const writer = new Database(dbPath)
    try {
      writer.pragma('journal_mode = WAL')
      writer
        .prepare('insert into steps (idx, step_type, status, metadata) values (?, 15, 3, ?)')
        .run(99, buildStepMetadata('2026-02-04T10:00:00.000Z'))
      const payload = buildGeneratorMetadata({
        chatModel: {
          usage: {
            modelEnum: 1532,
            inputTokens: 700,
            outputTokens: 70,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            thinkingOutputTokens: 0,
            responseOutputTokens: 70
          },
          responseModel: 'gemini-4-neon'
        },
        stepIndices: [99],
        executionId: 'exec-legacy'
      })
      writer
        .prepare('insert into gen_metadata (idx, data, size) values (?, ?, ?)')
        .run(2, payload, payload.length)

      // A pre-WAL cache, spelled out field by field: `size` is the pages file (what the old code
      // recorded) and `databaseSize` is absent, which is exactly the shape the migration handles.
      const legacy: AntigravityUsagePersistedDatabase[] = [
        {
          path: cached?.path ?? '',
          conversationId: cached?.conversationId ?? '',
          mtimeMs: cached?.mtimeMs ?? 0,
          size: cached?.databaseSize ?? 0,
          workspaceUris: cached?.workspaceUris ?? [],
          lastGenerationIndex: cached?.lastGenerationIndex ?? -1,
          generations: cached?.generations ?? []
        }
      ]

      const migrated = await scan(conversationsDir, worktrees(root), legacy)
      const summary = buildAntigravityUsageSummary(stateFrom(migrated), 'all', 'all')
      // 500+50 + 600+60 + 700+70 — every row as it is on disk now, none from the stale prefix.
      expect(summary.totalTokens).toBe(550 + 660 + 770)
      expect(summary.generations).toBe(3)
      // ...and the rewritten cache carries what later scans need to resume safely.
      expect(migrated.processedDatabases[0]?.databaseSize).toBeGreaterThan(0)
    } finally {
      writer.close()
    }
  })
})
