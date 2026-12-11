import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { UsageScanWorktreeRef } from '../usage/usage-provider-contract'
import { parseDevinTranscript } from './devin-transcript-parser'
import { scanDevinUsageFiles } from './devin-usage-scanner'

// Shapes mirror real ATIF transcripts; ids and paths are placeholders.
function transcript(steps: Record<string, unknown>[], overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    session_id: 'session-a',
    agent: { model_name: 'devin-model' },
    working_directory: '/work/repo',
    steps,
    ...overrides
  })
}

function step(metrics: Record<string, unknown>, timestamp = '2026-09-22T10:00:00Z') {
  return { timestamp, source: 'model', metrics }
}

describe('parseDevinTranscript', () => {
  const context = { sessionIndex: new Map() }

  it('counts prompt tokens with the cached subset and cache-side keys outside it', () => {
    const parsed = parseDevinTranscript(
      transcript([
        step({ prompt_tokens: 1000, completion_tokens: 100, cached_tokens: 400 }),
        // Claude-style keys sit outside prompt_tokens: cache reads join the
        // cached subset, cache writes count as fresh input.
        step({
          prompt_tokens: 500,
          completion_tokens: 50,
          cache_read_tokens: 200,
          cache_creation_tokens: 300
        }),
        // Steps without metrics or timestamps produce no events.
        { source: 'user' },
        step({})
      ]),
      '/logs/session-a.json',
      context
    )

    expect(parsed?.sessionId).toBe('session-a')
    expect(parsed?.cwd).toBe('/work/repo')
    expect(parsed?.events).toHaveLength(2)
    expect(parsed?.events[0]).toMatchObject({
      model: 'devin-model',
      inputTokens: 1000,
      cachedInputTokens: 400,
      outputTokens: 100,
      totalTokens: 1100
    })
    // prompt 500 + cache_read 200 + cache_write 300 = 1000 input; cached = 200.
    expect(parsed?.events[1]).toMatchObject({
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 50,
      totalTokens: 1050
    })
  })

  it('gives identical steps distinct event keys by occurrence', () => {
    const same = step({ prompt_tokens: 10, completion_tokens: 1 })
    const parsed = parseDevinTranscript(transcript([same, same]), '/x/s.json', context)
    expect(parsed?.events.map((event) => event.eventKey)).toEqual([
      expect.stringContaining('#0'),
      expect.stringContaining('#1')
    ])
  })
})

describe('scanDevinUsageFiles', () => {
  let root: string
  let transcriptsDir: string
  let agentLogsDir: string
  let worktreePath: string

  beforeEach(async () => {
    root = await realpath(mkdtempSync(join(tmpdir(), 'devin-usage-')))
    transcriptsDir = join(root, 'transcripts')
    agentLogsDir = join(root, 'agent_logs')
    worktreePath = join(root, 'repo')
    mkdirSync(transcriptsDir, { recursive: true })
    mkdirSync(agentLogsDir, { recursive: true })
    mkdirSync(worktreePath, { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const worktrees = (): UsageScanWorktreeRef[] => [
    { repoId: 'repo-1', worktreeId: 'wt-1', path: worktreePath, displayName: 'repo/main' }
  ]

  const dirs = () => [transcriptsDir, agentLogsDir]

  it('aggregates transcripts and attributes them to the Orca worktree', async () => {
    writeFileSync(
      join(transcriptsDir, 'session-a.json'),
      transcript(
        [
          step({ prompt_tokens: 1000, completion_tokens: 100, cached_tokens: 400 }),
          step({ prompt_tokens: 500, completion_tokens: 50 }, '2026-09-23T10:00:00Z')
        ],
        { working_directory: worktreePath }
      )
    )
    // Same session exported to agent_logs with identical steps: counted once.
    writeFileSync(
      join(agentLogsDir, 'session-a.json'),
      transcript(
        [
          step({ prompt_tokens: 1000, completion_tokens: 100, cached_tokens: 400 }),
          step({ prompt_tokens: 500, completion_tokens: 50 }, '2026-09-23T10:00:00Z')
        ],
        { working_directory: worktreePath }
      )
    )
    writeFileSync(
      join(transcriptsDir, 'session-b.json'),
      transcript([step({ prompt_tokens: 7, completion_tokens: 3 })], {
        session_id: 'session-b',
        working_directory: '/elsewhere/project'
      })
    )

    const result = await scanDevinUsageFiles(worktrees(), [], {
      transcriptDirs: dirs(),
      sessionsDbPath: null
    })

    expect(result.processedFiles).toHaveLength(3)
    const byId = new Map(result.sessions.map((session) => [session.sessionId, session]))
    expect(byId.get('session-a')).toMatchObject({
      eventCount: 2,
      totalInputTokens: 1500,
      totalCachedInputTokens: 400,
      totalOutputTokens: 150,
      totalTokens: 1650,
      primaryModel: 'devin-model',
      primaryWorktreeId: 'wt-1',
      primaryProjectLabel: 'repo/main'
    })
    expect(byId.get('session-b')).toMatchObject({
      totalTokens: 10,
      primaryWorktreeId: null
    })
    expect(result.dailyAggregates.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(1660)
  })

  it('reuses unchanged files and reparses only changed ones', async () => {
    const stablePath = join(transcriptsDir, 'stable.json')
    writeFileSync(
      stablePath,
      transcript([step({ prompt_tokens: 100, completion_tokens: 10 })], {
        session_id: 'stable'
      })
    )
    const first = await scanDevinUsageFiles(worktrees(), [], {
      transcriptDirs: dirs(),
      sessionsDbPath: null
    })
    expect(first.sessions[0]?.totalTokens).toBe(110)

    writeFileSync(
      stablePath,
      transcript([step({ prompt_tokens: 900, completion_tokens: 90 })], {
        session_id: 'stable'
      })
    )
    const second = await scanDevinUsageFiles(worktrees(), first.processedFiles, {
      transcriptDirs: dirs()
    })
    expect(second.sessions[0]?.totalTokens).toBe(990)
  })

  it('returns nothing when the transcript roots are missing', async () => {
    const result = await scanDevinUsageFiles(worktrees(), [], {
      transcriptDirs: [join(root, 'missing-a'), join(root, 'missing-b')],
      sessionsDbPath: null
    })
    expect(result).toEqual({ processedFiles: [], sessions: [], dailyAggregates: [] })
  })
})
