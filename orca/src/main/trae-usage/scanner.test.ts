import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { UsageScanWorktreeRef } from '../usage/usage-provider-contract'
import { parseTraeUsageLine } from './trae-usage-parser'
import { scanTraeUsageFiles } from './trae-usage-scanner'
import { buildTraeUsageSummary } from './snapshot-rollups'

// Shapes mirror real Trae rollout JSONL records (codex-ark layout); ids are placeholders.
const TS = '2026-12-21T07:36:47.813Z'
const SESSION_ID = '01a29788-149d-7bf1-a69c-f037d67c3b5c'

function metaRecord(cwd = '/work/repo', sessionId = SESSION_ID): Record<string, unknown> {
  return {
    timestamp: TS,
    ordinal: 0,
    type: 'session_meta',
    payload: {
      session_id: sessionId,
      id: sessionId,
      cwd,
      model_provider: 'trae',
      originator: 'codex_exec',
      cli_version: '0.225.0'
    }
  }
}

function turnContextRecord(cwd = '/work/repo', model = 'GLM-5.4'): Record<string, unknown> {
  return {
    timestamp: TS,
    type: 'turn_context',
    payload: { turn_id: 'turn-1', cwd, model, model_provider: 'trae' }
  }
}

function usageRecord(
  usage: Record<string, unknown>,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    timestamp: TS,
    type: 'token_usage_record',
    payload: {
      thread_id: 'thread-1',
      session_id: SESSION_ID,
      turn_id: 'turn-1',
      response_id: 'resp-1',
      usage,
      per_model_token_usage: { entries: [{ identity: { model: 'GLM-5.4' } }] },
      ...overrides
    }
  }
}

function toJsonl(records: Record<string, unknown>[]): string {
  return `${records.map((entry) => JSON.stringify(entry)).join('\n')}\n`
}

function parseContext() {
  return { sessionId: SESSION_ID, cwd: null, model: null, seenRequests: new Map<string, string>() }
}

describe('parseTraeUsageLine', () => {
  it('reads payload.usage with cached and reasoning subsets', () => {
    const context = parseContext()
    parseTraeUsageLine(JSON.stringify(metaRecord()), context)
    const events = parseTraeUsageLine(
      JSON.stringify(
        usageRecord({
          input_tokens: 1000,
          output_tokens: 100,
          total_tokens: 1100,
          cached_input_tokens: 400,
          reasoning_output_tokens: 30
        })
      ),
      context
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      sessionId: SESSION_ID,
      model: 'GLM-5.4',
      cwd: '/work/repo',
      inputTokens: 1000,
      cachedInputTokens: 400,
      cacheReported: true,
      outputTokens: 100,
      reasoningOutputTokens: 30,
      totalTokens: 1100
    })
  })

  it('marks records without any cache field as unmeasured, not zero-cache', () => {
    const context = parseContext()
    const events = parseTraeUsageLine(
      JSON.stringify(
        usageRecord(
          { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
          { per_model_token_usage: undefined }
        )
      ),
      context
    )
    expect(events[0]).toMatchObject({ cachedInputTokens: 0, cacheReported: false })
  })

  it('treats cache_creation_input_tokens and cacheStats as reported telemetry', () => {
    const context = parseContext()
    const creation = parseTraeUsageLine(
      JSON.stringify(
        usageRecord(
          {
            input_tokens: 500,
            output_tokens: 50,
            total_tokens: 550,
            cache_creation_input_tokens: 200
          },
          { per_model_token_usage: undefined }
        )
      ),
      context
    )
    expect(creation[0]).toMatchObject({ cachedInputTokens: 0, cacheReported: true })

    const stats = parseTraeUsageLine(
      JSON.stringify(
        usageRecord(
          { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          {
            per_model_token_usage: undefined,
            context_usage: { cache_stats: { hit_rate: 0.5 } }
          }
        )
      ),
      parseContext()
    )
    expect(stats[0]).toMatchObject({ cacheReported: true })
  })

  it('falls back to per-model camelCase cache fields when usage omits them', () => {
    const context = parseContext()
    const events = parseTraeUsageLine(
      JSON.stringify(
        usageRecord(
          { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
          {
            per_model_token_usage: {
              entries: [
                { identity: { model: 'A' }, usage: { cachedInputTokens: 300 } },
                { identity: { model: 'B' }, usage: { cachedInputTokens: 200 } }
              ]
            }
          }
        )
      ),
      context
    )
    expect(events[0]).toMatchObject({ cachedInputTokens: 500, cacheReported: true })
  })

  it('dedupes a re-emitted request and falls back to the turn_context model', () => {
    const context = parseContext()
    parseTraeUsageLine(JSON.stringify(turnContextRecord('/work/repo', 'Seed-2.1-Turbo')), context)
    const line = JSON.stringify(
      usageRecord(
        { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        { per_model_token_usage: undefined }
      )
    )
    expect(parseTraeUsageLine(line, context)).toHaveLength(1)
    expect(parseTraeUsageLine(line, context)).toEqual([])
    expect(context.model).toBe('Seed-2.1-Turbo')
  })

  it('ignores cumulative counters and event_msg mirrors', () => {
    const context = parseContext()
    const mirror = {
      timestamp: TS,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        thread_id: 'thread-1',
        turn_id: 'turn-1',
        response_id: 'resp-1',
        info: { last_token_usage: { input_tokens: 999, output_tokens: 999, total_tokens: 1998 } }
      }
    }
    expect(parseTraeUsageLine(JSON.stringify(mirror), context)).toEqual([])
    // thread_token_usage rides along on the record but is never summed separately.
    const events = parseTraeUsageLine(
      JSON.stringify(
        usageRecord(
          { input_tokens: 10, output_tokens: 5 },
          { thread_token_usage: { input_tokens: 999, output_tokens: 999, total_tokens: 1998 } }
        )
      ),
      context
    )
    expect(events[0]).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 15 })
  })
})

describe('scanTraeUsageFiles', () => {
  let root: string
  let sessionsDir: string
  let worktreePath: string

  beforeEach(async () => {
    root = await realpath(mkdtempSync(join(tmpdir(), 'trae-usage-')))
    sessionsDir = join(root, 'sessions')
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
    dayDir: string,
    sessionId: string,
    records: Record<string, unknown>[]
  ): string {
    const dir = join(sessionsDir, '2026', '12', dayDir)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `rollout-2026-12-21T07-36-47-${sessionId}.jsonl`)
    writeFileSync(file, toJsonl(records))
    return file
  }

  it('aggregates rollout logs and attributes worktrees', async () => {
    writeSessionLog('21', SESSION_ID, [
      metaRecord(worktreePath),
      turnContextRecord(worktreePath),
      usageRecord(
        {
          input_tokens: 1000,
          output_tokens: 100,
          total_tokens: 1100,
          cached_input_tokens: 400
        },
        { timestamp: '2026-12-21T08:00:00Z' }
      ),
      usageRecord(
        { input_tokens: 500, output_tokens: 50, total_tokens: 550 },
        { timestamp: '2026-12-21T08:01:00Z', turn_id: 'turn-2', response_id: 'resp-2' }
      )
    ])
    const otherSession = 'aaaaaaaa-1111-4222-8333-444455556666'
    writeSessionLog('22', otherSession, [
      metaRecord(worktreePath, otherSession),
      usageRecord(
        { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
        {
          timestamp: '2026-12-22T08:00:00Z',
          thread_id: 'thread-2',
          session_id: 'aaaaaaaa-1111-4222-8333-444455556666',
          response_id: 'resp-9'
        }
      )
    ])

    const result = await scanTraeUsageFiles(worktrees(), [], { sessionsDir })

    expect(result.sessions).toHaveLength(2)
    const byId = new Map(result.sessions.map((session) => [session.sessionId, session]))
    expect(byId.get(SESSION_ID)).toMatchObject({
      eventCount: 2,
      totalInputTokens: 1500,
      totalCachedInputTokens: 400,
      totalOutputTokens: 150,
      totalTokens: 1650,
      primaryModel: 'GLM-5.4',
      primaryWorktreeId: 'wt-1',
      primaryProjectLabel: 'repo/main'
    })
    expect(byId.get('aaaaaaaa-1111-4222-8333-444455556666')).toMatchObject({ totalTokens: 10 })
    expect(result.dailyAggregates.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(1660)
  })

  it('tracks cache-unreported input separately from measured cache hits', async () => {
    writeSessionLog('21', SESSION_ID, [
      metaRecord(worktreePath),
      // Built-in trae gateway shape: usage carries no cache fields at all.
      usageRecord(
        { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
        { per_model_token_usage: undefined }
      ),
      usageRecord(
        {
          input_tokens: 500,
          output_tokens: 50,
          total_tokens: 550,
          cached_input_tokens: 200
        },
        {
          timestamp: '2026-12-21T08:01:00Z',
          turn_id: 'turn-2',
          response_id: 'resp-2',
          per_model_token_usage: undefined
        }
      )
    ])

    const result = await scanTraeUsageFiles(worktrees(), [], { sessionsDir })

    expect(result.sessions[0]).toMatchObject({
      totalInputTokens: 1500,
      totalCachedInputTokens: 200,
      unmeasuredInputTokens: 1000,
      cacheReportedEvents: 1
    })
    expect(result.dailyAggregates[0]).toMatchObject({
      inputTokens: 1500,
      cachedInputTokens: 200,
      unmeasuredInputTokens: 1000,
      cacheReportedEvents: 1
    })
    const summary = buildTraeUsageSummary('all', 'all', result.dailyAggregates, result.sessions)
    expect(summary).toMatchObject({
      inputTokens: 1500,
      cachedInputTokens: 200,
      unmeasuredInputTokens: 1000,
      hasReportedCache: true
    })
  })

  it('reports hasReportedCache false when no record carries cache fields', async () => {
    writeSessionLog('21', SESSION_ID, [
      metaRecord(worktreePath),
      usageRecord(
        { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
        { per_model_token_usage: undefined }
      )
    ])

    const result = await scanTraeUsageFiles(worktrees(), [], { sessionsDir })
    const summary = buildTraeUsageSummary('all', 'all', result.dailyAggregates, result.sessions)

    expect(summary).toMatchObject({
      inputTokens: 1000,
      cachedInputTokens: 0,
      unmeasuredInputTokens: 1000,
      hasReportedCache: false
    })
  })

  it('reuses unchanged files and reparses appended ones', async () => {
    const file = writeSessionLog('21', SESSION_ID, [
      metaRecord(worktreePath),
      usageRecord({ input_tokens: 100, output_tokens: 10, total_tokens: 110 })
    ])
    const first = await scanTraeUsageFiles(worktrees(), [], { sessionsDir })
    expect(first.sessions[0]?.totalTokens).toBe(110)

    appendFileSync(
      file,
      toJsonl([
        usageRecord(
          { input_tokens: 200, output_tokens: 20, total_tokens: 220 },
          { timestamp: '2026-12-21T09:00:00Z', turn_id: 'turn-2', response_id: 'resp-2' }
        )
      ])
    )
    const second = await scanTraeUsageFiles(worktrees(), first.processedFiles, { sessionsDir })
    expect(second.sessions[0]).toMatchObject({ eventCount: 2, totalTokens: 330 })
  })

  it('returns nothing when the sessions root is missing', async () => {
    const result = await scanTraeUsageFiles(worktrees(), [], {
      sessionsDir: join(root, 'missing')
    })
    expect(result).toEqual({ processedFiles: [], sessions: [], dailyAggregates: [] })
  })
})
