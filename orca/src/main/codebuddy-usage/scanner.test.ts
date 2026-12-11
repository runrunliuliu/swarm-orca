import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { UsageScanWorktreeRef } from '../usage/usage-provider-contract'
import { parseCodebuddyUsageLine } from './codebuddy-usage-parser'
import { scanCodebuddyUsageFiles } from './codebuddy-usage-scanner'

// Shapes mirror real CodeBuddy session JSONL records; ids and paths are placeholders.
const TS_MS = Date.parse('2026-09-22T10:00:00Z')

function usageRecord(
  rawUsage: Record<string, unknown>,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    type: 'assistant',
    timestamp: TS_MS,
    cwd: '/work/repo',
    sessionId: 'session-a',
    providerData: { model: 'codebuddy-model', rawUsage },
    ...overrides
  }
}

function toJsonl(records: Record<string, unknown>[]): string {
  return `${records.map((entry) => JSON.stringify(entry)).join('\n')}\n`
}

describe('parseCodebuddyUsageLine', () => {
  it('reads rawUsage with cached and reasoning subsets', () => {
    const context = { sessionId: 's1', cwd: null, occurrences: new Map<string, number>() }
    const events = parseCodebuddyUsageLine(
      JSON.stringify(
        usageRecord({
          prompt_tokens: 1000,
          completion_tokens: 100,
          total_tokens: 1100,
          prompt_tokens_details: { cached_tokens: 400 },
          completion_tokens_details: { reasoning_tokens: 30 }
        })
      ),
      context
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      // The log's owning session wins over the record's own sessionId.
      sessionId: 's1',
      model: 'codebuddy-model',
      cwd: '/work/repo',
      inputTokens: 1000,
      cachedInputTokens: 400,
      outputTokens: 100,
      reasoningOutputTokens: 30,
      totalTokens: 1100
    })
  })

  it('skips lines without rawUsage and inherits cwd across records', () => {
    const context = { sessionId: 's1', cwd: null, occurrences: new Map<string, number>() }
    expect(
      parseCodebuddyUsageLine(JSON.stringify({ type: 'user', timestamp: TS_MS }), context)
    ).toEqual([])
    expect(parseCodebuddyUsageLine('not json rawUsage', context)).toEqual([])

    // A record without cwd inherits the latest one the file reported.
    parseCodebuddyUsageLine(
      JSON.stringify(usageRecord({ prompt_tokens: 1, completion_tokens: 1 })),
      context
    )
    const events = parseCodebuddyUsageLine(
      JSON.stringify(usageRecord({ prompt_tokens: 10, completion_tokens: 5 }, { cwd: undefined })),
      context
    )
    expect(events[0]?.cwd).toBe('/work/repo')
  })
})

describe('scanCodebuddyUsageFiles', () => {
  let root: string
  let projectsDir: string
  let worktreePath: string

  beforeEach(async () => {
    root = await realpath(mkdtempSync(join(tmpdir(), 'codebuddy-usage-')))
    projectsDir = join(root, 'projects')
    worktreePath = join(root, 'repo')
    mkdirSync(worktreePath, { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const worktrees = (): UsageScanWorktreeRef[] => [
    { repoId: 'repo-1', worktreeId: 'wt-1', path: worktreePath, displayName: 'repo/main' }
  ]

  function writeSessionLog(
    bucket: string,
    sessionId: string,
    records: Record<string, unknown>[],
    cwd = worktreePath
  ): string {
    const dir = join(projectsDir, bucket)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${sessionId}.jsonl`)
    writeFileSync(file, toJsonl(records.map((record) => ({ ...record, cwd }))))
    return file
  }

  it('aggregates sessions, folds subagent logs into the parent, and attributes worktrees', async () => {
    writeSessionLog('bucket-a', 'session-a', [
      usageRecord(
        {
          prompt_tokens: 1000,
          completion_tokens: 100,
          total_tokens: 1100,
          prompt_tokens_details: { cached_tokens: 400 }
        },
        { timestamp: TS_MS }
      ),
      usageRecord(
        { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550 },
        { timestamp: TS_MS + 1000 }
      )
    ])
    // Subagent log: discovery maps it to the parent session id.
    const subDir = join(projectsDir, 'bucket-a', 'session-a', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(
      join(subDir, 'agent-1.jsonl'),
      toJsonl([
        {
          ...usageRecord(
            { prompt_tokens: 40, completion_tokens: 4, total_tokens: 44 },
            { timestamp: TS_MS + 2000, sessionId: 'agent-1' }
          ),
          cwd: worktreePath
        }
      ])
    )
    writeSessionLog('bucket-b', 'session-b', [
      usageRecord({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 })
    ])

    const result = await scanCodebuddyUsageFiles(worktrees(), [], { projectsDir })

    expect(result.sessions).toHaveLength(2)
    const byId = new Map(result.sessions.map((session) => [session.sessionId, session]))
    expect(byId.get('session-a')).toMatchObject({
      eventCount: 3,
      totalInputTokens: 1540,
      totalCachedInputTokens: 400,
      totalOutputTokens: 154,
      totalTokens: 1694,
      primaryModel: 'codebuddy-model',
      primaryWorktreeId: 'wt-1',
      primaryProjectLabel: 'repo/main'
    })
    expect(byId.get('session-b')).toMatchObject({ totalTokens: 10 })
    expect(result.dailyAggregates.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(1704)
  })

  it('reuses unchanged files and reparses appended ones', async () => {
    const file = writeSessionLog('bucket-a', 'session-a', [
      usageRecord({ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 })
    ])
    const first = await scanCodebuddyUsageFiles(worktrees(), [], { projectsDir })
    expect(first.sessions[0]?.totalTokens).toBe(110)

    appendFileSync(
      file,
      toJsonl([
        usageRecord(
          { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
          { timestamp: TS_MS + 5000 }
        )
      ])
    )
    const second = await scanCodebuddyUsageFiles(worktrees(), first.processedFiles, {
      projectsDir
    })
    expect(second.sessions[0]).toMatchObject({ eventCount: 2, totalTokens: 330 })
  })

  it('returns nothing when the projects root is missing', async () => {
    const result = await scanCodebuddyUsageFiles(worktrees(), [], {
      projectsDir: join(root, 'missing')
    })
    expect(result).toEqual({ processedFiles: [], sessions: [], dailyAggregates: [] })
  })
})
