import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AutoEvolveCenterSnapshot, AutoEvolveItem } from '../shared/auto-evolve-center-types'
import type { QuotaRoutingStatus } from '../shared/agent-quota-routing-types'
import type { WorktreeMeta } from '../shared/worktree/meta-types'
import type { GlobalSettings } from '../shared/global-settings-types'
import {
  BotBriefingService,
  buildAutoEvolveSection,
  buildBotTasksSection,
  buildQuotaSection,
  buildWorktreeSection,
  listBotBriefingTasks,
  renderBriefingMarkdown,
  type BotBriefingTaskEntry
} from './bot-briefing-service'

const NOW = new Date(2025, 5, 15, 10, 0, 0).getTime()

function aeDecision(key: string, validUntil: number): AutoEvolveItem['decision'] {
  return {
    key,
    question: `Question for ${key}?`,
    options: [],
    validUntil,
    type: 'decision',
    impact: '',
    recommended: '',
    comparison: {},
    consequence: '',
    evidence: '',
    rollback: '',
    reversibility: ''
  }
}

function aeItem(overrides: Partial<AutoEvolveItem>): AutoEvolveItem {
  return {
    id: 'item-1',
    repo: 'o/r',
    issue: 42,
    title: 'task',
    state: 'open',
    kind: 'decision',
    reason: '',
    head: '',
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    ...overrides
  }
}

function aeSnapshot(items: AutoEvolveItem[]): AutoEvolveCenterSnapshot {
  return { runs: [], items, policies: [] }
}

function worktreeMeta(overrides: Partial<WorktreeMeta>): WorktreeMeta {
  return {
    displayName: 'wt',
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: NOW,
    ...overrides
  }
}

function quotaStatus(pools: QuotaRoutingStatus['pools']): QuotaRoutingStatus {
  return {
    configPath: '/tmp/quota.json',
    configLoaded: true,
    configError: null,
    poolCount: pools.length,
    candidateCount: 0,
    pools
  }
}

function pool(poolId: string, overrides?: {
  activeInFlight?: number
  maxConcurrency?: number
  cooldownUntil?: number | null
  offPeakDiscount?: QuotaRoutingStatus['pools'][number]['config']['offPeakDiscount']
}): QuotaRoutingStatus['pools'][number] {
  return {
    config: {
      poolId,
      label: poolId,
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 60,
      offPeakDiscount: overrides?.offPeakDiscount
    },
    snapshot: {
      poolId,
      observedAt: NOW,
      source: 'live_quota',
      isStale: false,
      primaryWindow: null,
      secondaryWindow: null,
      localBudgetUsedPercent: null,
      activeInFlight: overrides?.activeInFlight ?? 0,
      maxConcurrency: overrides?.maxConcurrency,
      cooldownUntil: overrides?.cooldownUntil ?? null,
      cooldownReason: null,
      recentErrorCount: 0
    }
  }
}

function taskEntry(overrides: Partial<BotBriefingTaskEntry>): BotBriefingTaskEntry {
  return {
    taskId: '20240101-fix-login-a1b2c3',
    title: 'Fix login',
    status: 'active',
    updatedAt: NOW,
    ...overrides
  }
}

describe('buildAutoEvolveSection', () => {
  it('summarizes merged work and pending decisions with deep links', () => {
    const snapshot = aeSnapshot([
      aeItem({
        id: 'merged-1',
        kind: 'delivery',
        taskFlow: { state: 'merged', mergedAt: NOW - 60_000 }
      }),
      aeItem({
        id: 'decision-1',
        decision: aeDecision('dec-1', NOW + 60_000)
      })
    ])
    const section = buildAutoEvolveSection(snapshot, NOW, 24 * 60 * 60_000)
    expect(section.unavailable).toBeUndefined()
    expect(section.items[0]?.title).toContain('1 task delivered/merged')
    expect(section.items[0]?.title).toContain('1 decision')
    const decisionItem = section.items.find((entry) => entry.id === 'auto-evolve:decision:item-1:decision-1' || entry.id.includes('decision-1'))
    expect(decisionItem?.target).toEqual({
      kind: 'auto-evolve',
      view: 'decisions',
      decisionKey: 'dec-1'
    })
  })

  it('excludes expired decisions and marks a missing snapshot unavailable', () => {
    const expired = aeSnapshot([
      aeItem({ id: 'd', decision: aeDecision('old', NOW - 1) })
    ])
    const section = buildAutoEvolveSection(expired, NOW, 24 * 60 * 60_000)
    expect(section.items).toHaveLength(1)
    expect(section.items[0]?.title).toContain('0 decisions')
    expect(buildAutoEvolveSection(null, NOW, 1).unavailable).toBeTruthy()
  })
})

describe('buildWorktreeSection', () => {
  it('flags unread and idle linked-PR worktrees without archived rows', () => {
    const metas: Record<string, WorktreeMeta> = {
      'r1::/a': worktreeMeta({ displayName: 'Alpha', isUnread: true }),
      'r1::/b': worktreeMeta({
        displayName: 'Beta',
        linkedPR: 7,
        lastActivityAt: NOW - 10 * 24 * 60 * 60_000
      }),
      'r1::/c': worktreeMeta({ displayName: 'Archived', isArchived: true, isUnread: true })
    }
    const section = buildWorktreeSection(metas, NOW, 7 * 24 * 60 * 60_000)
    const unread = section.items.find((entry) => entry.id === 'worktrees:unread:r1::/a')
    expect(unread?.target).toEqual({ kind: 'worktree', worktreeId: 'r1::/a' })
    const idle = section.items.find((entry) => entry.id === 'worktrees:idle:r1::/b')
    expect(idle?.detail).toContain('linked PR #7')
    expect(section.items.some((entry) => entry.id.includes('/c'))).toBe(false)
  })

  it('reports a clean state when nothing needs attention', () => {
    const section = buildWorktreeSection(
      { 'r1::/a': worktreeMeta({}) },
      NOW,
      7 * 24 * 60 * 60_000
    )
    expect(section.items[0]?.title).toContain('none flagged')
  })
})

describe('buildQuotaSection', () => {
  it('is unavailable without a loaded config', () => {
    expect(buildQuotaSection(null, NOW).unavailable).toBeTruthy()
    const invalid: QuotaRoutingStatus = {
      ...quotaStatus([]),
      configLoaded: false,
      configError: 'bad json'
    }
    expect(buildQuotaSection(invalid, NOW).unavailable).toBe('bad json')
  })

  it('summarizes availability and surfaces cooling pools', () => {
    const section = buildQuotaSection(
      quotaStatus([
        pool('free', { activeInFlight: 0, maxConcurrency: 2 }),
        pool('busy', { activeInFlight: 2, maxConcurrency: 2 }),
        pool('cool', { cooldownUntil: NOW + 60_000 })
      ]),
      NOW
    )
    expect(section.items[0]?.title).toBe('1/3 pools available now')
    const cool = section.items.find((entry) => entry.id === 'quota:pool:cool')
    expect(cool?.detail ?? cool?.title).toContain('cooling down')
    expect(section.items.every((entry) => entry.target?.kind === 'quota-routing')).toBe(true)
  })
})

describe('buildBotTasksSection', () => {
  it('counts open work and lists stale paused tasks', () => {
    const section = buildBotTasksSection(
      [
        taskEntry({ taskId: '20240101-a-bbbbbbbb', title: 'Active', status: 'active' }),
        taskEntry({
          taskId: '20240101-c-dddddddd',
          title: 'Stale paused',
          status: 'paused',
          updatedAt: NOW - 8 * 24 * 60 * 60_000
        }),
        taskEntry({
          taskId: '20240101-e-eeeeeeee',
          title: 'Done',
          status: 'done',
          updatedAt: NOW - 30 * 24 * 60 * 60_000
        })
      ],
      NOW,
      7 * 24 * 60 * 60_000
    )
    expect(section.items[0]?.title).toContain('1 in progress')
    expect(section.items[0]?.title).toContain('1 paused')
    expect(section.items.some((entry) => entry.id.includes('Stale paused') || entry.title === 'Stale paused')).toBe(true)
  })
})

describe('listBotBriefingTasks', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bot-briefing-tasks-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads valid task.json files and skips foreign or invalid entries', async () => {
    const tasksDir = join(dir, 'tasks')
    const valid = join(tasksDir, '20240101-fix-login-a1b2c3')
    mkdirSync(valid, { recursive: true })
    writeFileSync(
      join(valid, 'task.json'),
      JSON.stringify({
        taskId: '20240101-fix-login-a1b2c3',
        title: 'Fix login',
        status: 'paused',
        updatedAt: NOW,
        linkedRepos: [],
        linkedIssues: [],
        linkedWorktrees: []
      })
    )
    mkdirSync(join(tasksDir, 'not-a-task-id'), { recursive: true })
    writeFileSync(join(tasksDir, 'not-a-task-id', 'task.json'), '{}')
    mkdirSync(join(tasksDir, '20240101-bad-cafe1234'), { recursive: true })
    writeFileSync(
      join(tasksDir, '20240101-bad-cafe1234', 'task.json'),
      '{"taskId":"20240101-bad-cafe1234"}'
    )
    const tasks = await listBotBriefingTasks(dir)
    expect(tasks).toEqual([
      {
        taskId: '20240101-fix-login-a1b2c3',
        title: 'Fix login',
        status: 'paused',
        updatedAt: NOW
      }
    ])
  })

  it('returns an empty list when the tasks dir is absent', async () => {
    expect(await listBotBriefingTasks(dir)).toEqual([])
  })
})

type BriefingSettings = Pick<GlobalSettings, 'botBriefingEnabled' | 'botBriefingTime'>
type BriefingChangedHandler = (event: { generatedAt: number; date: string }) => void

describe('BotBriefingService', () => {
  let dir: string
  let briefingsDir: string
  let now: number
  let settings: BriefingSettings
  let onChanged: ReturnType<typeof vi.fn<BriefingChangedHandler>>

  function makeService(overrides?: Partial<ConstructorParameters<typeof BotBriefingService>[0]>) {
    return new BotBriefingService({
      getWorktreeMetas: () => ({}),
      getSettings: () => settings,
      botHome: dir,
      briefingsDir,
      now: () => now,
      getAutoEvolveSnapshot: async () => null,
      getQuotaStatus: async () => null,
      onChanged,
      intervalMs: 60_000,
      retryIntervalMs: 1,
      ...overrides
    })
  }

  function briefingFiles(): string[] {
    return existsSync(briefingsDir) ? readdirSync(briefingsDir).sort() : []
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bot-briefing-'))
    briefingsDir = join(dir, 'briefings')
    now = NOW
    settings = {}
    onChanged = vi.fn<BriefingChangedHandler>()
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('generate() writes markdown + JSON sidecar and broadcasts once', async () => {
    const service = makeService()
    const briefing = await service.generate()
    expect(briefing.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(briefing.sections.map((section) => section.kind)).toEqual([
      'auto-evolve',
      'worktrees',
      'quota',
      'bot-tasks'
    ])
    const files = briefingFiles()
    expect(files).toContain(`${briefing.date}.md`)
    expect(files).toContain(`${briefing.date}.json`)
    const markdown = readFileSync(join(briefingsDir, `${briefing.date}.md`), 'utf8')
    expect(markdown).toContain('# BOT daily briefing')
    expect(markdown).toContain('## Auto Evolve')
    const persisted = JSON.parse(readFileSync(join(briefingsDir, `${briefing.date}.json`), 'utf8'))
    expect(persisted.generatedAt).toBe(briefing.generatedAt)
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(onChanged).toHaveBeenCalledWith({ generatedAt: briefing.generatedAt, date: briefing.date })
    expect(await service.getLatest()).toEqual(briefing)
  })

  it('getLatest() falls back to the newest on-disk briefing after restart', async () => {
    const first = makeService()
    const briefing = await first.generate()
    const second = makeService()
    expect(await second.getLatest()).toEqual(briefing)
  })

  it('rotates briefings down to the retention count', async () => {
    mkdirSync(briefingsDir, { recursive: true })
    for (const date of ['2025-01-01', '2025-01-02', '2025-01-03']) {
      writeFileSync(join(briefingsDir, `${date}.md`), 'old\n')
      writeFileSync(join(briefingsDir, `${date}.json`), '{}\n')
    }
    const service = makeService({ retentionCount: 2 })
    const briefing = await service.generate()
    const remaining = briefingFiles()
    expect(remaining).not.toContain('2025-01-01.md')
    expect(remaining).not.toContain('2025-01-01.json')
    expect(remaining).toContain('2025-01-03.md')
    expect(remaining).toContain(`${briefing.date}.md`)
    expect(remaining).toHaveLength(4)
  })

  it('first-wake mode writes once per day and skips when disabled', async () => {
    const service = makeService()
    const tick = () => service.tick()
    await tick()
    expect(briefingFiles().some((name) => name.endsWith('.md'))).toBe(true)
    const callsAfterFirst = onChanged.mock.calls.length
    await tick()
    expect(onChanged.mock.calls.length).toBe(callsAfterFirst)

    settings = { botBriefingEnabled: false }
    now += 24 * 60 * 60_000
    rmSync(briefingsDir, { recursive: true, force: true })
    await tick()
    expect(briefingFiles()).toEqual([])
  })

  it('configured-time mode waits for the local HH:MM before generating', async () => {
    settings = { botBriefingTime: '12:00' }
    now = new Date(2025, 5, 15, 10, 0, 0).getTime()
    const service = makeService()
    const tick = () => service.tick()
    await tick()
    expect(briefingFiles()).toEqual([])

    now = new Date(2025, 5, 15, 12, 30, 0).getTime()
    await tick()
    expect(briefingFiles().some((name) => name.endsWith('.md'))).toBe(true)

    // Same day, second tick must not regenerate.
    const calls = onChanged.mock.calls.length
    now = new Date(2025, 5, 15, 13, 0, 0).getTime()
    await tick()
    expect(onChanged.mock.calls.length).toBe(calls)
  })

  it('configured-time mode skips an existing same-day briefing after restart', async () => {
    settings = { botBriefingTime: '12:00' }
    now = new Date(2025, 5, 15, 12, 30, 0).getTime()
    await makeService().tick()
    expect(briefingFiles().some((name) => name.endsWith('.md'))).toBe(true)
    expect(onChanged).toHaveBeenCalledTimes(1)

    // A fresh service instance (app restart) sees today's file and stays quiet.
    await makeService().tick()
    expect(onChanged).toHaveBeenCalledTimes(1)
  })
})

describe('renderBriefingMarkdown', () => {
  it('renders every section with unavailable markers intact', async () => {
    const service = new BotBriefingService({
      getWorktreeMetas: () => ({}),
      getSettings: () => ({}),
      botHome: mkdtempSync(join(tmpdir(), 'bot-briefing-md-')),
      briefingsDir: mkdtempSync(join(tmpdir(), 'bot-briefing-md-out-')),
      now: () => NOW
    })
    const briefing = await service.generate()
    const markdown = renderBriefingMarkdown(briefing)
    for (const kind of ['auto-evolve', 'worktrees', 'quota', 'bot-tasks']) {
      expect(markdown).toContain(`## ${kind === 'auto-evolve' ? 'Auto Evolve' : kind === 'worktrees' ? 'Worktrees' : kind === 'quota' ? 'Quota Routing' : 'BOT Tasks'}`)
    }
    expect(markdown).toContain('_unavailable:')
  })
})
