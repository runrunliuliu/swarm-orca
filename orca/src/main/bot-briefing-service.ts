import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  botBriefing,
  botBriefingChangedEvent,
  type BotBriefing,
  type BotBriefingItem,
  type BotBriefingSection,
  type BotBriefingTarget
} from '../shared/bot-briefing-types'
import { botTask, botTaskId } from '../shared/bot-context'
import type { AutoEvolveCenterSnapshot, AutoEvolveItem } from '../shared/auto-evolve-center-types'
import type {
  QuotaRoutingPoolStatus,
  QuotaRoutingStatus
} from '../shared/agent-quota-routing-types'
import {
  isOffPeakDiscountActive,
  nextOffPeakActivationMs
} from '../shared/agent-quota-off-peak-discount'
import type { WorktreeMeta } from '../shared/worktree/meta-types'
import type { GlobalSettings } from '../shared/global-settings-types'
import { durableWriteTempPath, writeFileDurable } from './durable-file-write'

export const BOT_BRIEFING_DEFAULT_RETENTION = 14
export const BOT_BRIEFING_DEFAULT_INTERVAL_MS = 60_000
export const BOT_BRIEFING_DEFAULT_RETRY_MS = 15 * 60_000
export const BOT_BRIEFING_DEFAULT_SECTION_TIMEOUT_MS = 20_000
export const BOT_BRIEFING_STALE_TASK_MS = 7 * 24 * 60 * 60_000
export const BOT_BRIEFING_IDLE_WORKTREE_MS = 7 * 24 * 60 * 60_000
export const BOT_BRIEFING_AUTO_EVOLVE_WINDOW_MS = 24 * 60 * 60_000
const MAX_PENDING_DECISIONS = 10
const MAX_STALE_TASK_ITEMS = 10
const MAX_IDLE_WORKTREE_ITEMS = 10
const MAX_NOTABLE_POOLS = 12

export type BotBriefingServiceDeps = {
  /** Worktree metadata rows (all hosts); read synchronously from the store. */
  getWorktreeMetas: () => Record<string, WorktreeMeta>
  /** Only the briefing schedule fields are read; a full GlobalSettings
   *  satisfies this pick. */
  getSettings: () => Pick<GlobalSettings, 'botBriefingEnabled' | 'botBriefingTime'>
  /** BOT home that owns tasks/; briefings land in <botHome>/briefings. */
  botHome: string
  briefingsDir?: string
  now?: () => number
  /** One coalesced read-only Auto Evolve snapshot fetch; null = unconfigured. */
  getAutoEvolveSnapshot?: () => Promise<AutoEvolveCenterSnapshot | null>
  getQuotaStatus?: () => Promise<QuotaRoutingStatus | null>
  /** Broadcast hook for `bot-briefing:changed`; invoked after a successful write. */
  onChanged?: (event: { generatedAt: number; date: string }) => void
  retentionCount?: number
  intervalMs?: number
  retryIntervalMs?: number
  sectionTimeoutMs?: number
  staleTaskMs?: number
  idleWorktreeMs?: number
  autoEvolveWindowMs?: number
}

function localDateKey(now: number): string {
  const date = new Date(now)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function localTimeHHMM(now: number): string {
  const date = new Date(now)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** Local "HH:MM" today as epoch ms; null when the configured value is invalid. */
function localTimeTodayMs(now: number, hhmm: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
  if (!match) {
    return null
  }
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) {
    return null
  }
  const date = new Date(now)
  date.setHours(hours, minutes, 0, 0)
  return date.getTime()
}

function formatAge(ms: number): string {
  const days = Math.floor(ms / (24 * 60 * 60_000))
  if (days >= 1) {
    return `${days}d`
  }
  const hours = Math.floor(ms / (60 * 60_000))
  if (hours >= 1) {
    return `${hours}h`
  }
  return `${Math.max(1, Math.floor(ms / 60_000))}m`
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function item(
  id: string,
  title: string,
  extra?: Partial<BotBriefingItem>
): BotBriefingItem {
  return { id, title: truncate(title, 500), ...extra }
}

function autoEvolveMergedAt(entry: AutoEvolveItem): number | null {
  const mergedAt = entry.taskFlow?.mergedAt
  if (typeof mergedAt === 'number' && Number.isFinite(mergedAt)) {
    return mergedAt
  }
  return null
}

export function buildAutoEvolveSection(
  snapshot: AutoEvolveCenterSnapshot | null,
  now: number,
  windowMs: number
): BotBriefingSection {
  const section: BotBriefingSection = { kind: 'auto-evolve', items: [] }
  if (!snapshot) {
    section.unavailable = 'auto-evolve snapshot unavailable'
    return section
  }
  const pendingDecisions = snapshot.items.filter(
    (entry) =>
      entry.kind === 'decision' &&
      entry.decision != null &&
      entry.decision.validUntil > now
  )
  const mergedRecent = snapshot.items.filter((entry) => {
    const isMerged = entry.taskFlow?.state === 'merged' || entry.merged === true
    if (!isMerged) {
      return false
    }
    const at = autoEvolveMergedAt(entry)
    return at !== null && at >= now - windowMs
  })
  section.items.push(
    item(
      'auto-evolve:summary',
      `${mergedRecent.length} task${mergedRecent.length === 1 ? '' : 's'} delivered/merged in the last 24h · ${pendingDecisions.length} decision${pendingDecisions.length === 1 ? '' : 's'} need you`,
      { tone: pendingDecisions.length > 0 ? 'attention' : 'neutral' }
    )
  )
  for (const entry of pendingDecisions.slice(0, MAX_PENDING_DECISIONS)) {
    const decision = entry.decision
    if (!decision) {
      continue
    }
    const target: BotBriefingTarget = {
      kind: 'auto-evolve',
      view: 'decisions',
      decisionKey: decision.key
    }
    section.items.push(
      item(`auto-evolve:decision:${entry.id}`, `#${entry.issue} ${decision.question}`, {
        detail: [entry.project, entry.repo].filter(Boolean).join(' · ') || undefined,
        tone: 'attention',
        target
      })
    )
  }
  if (pendingDecisions.length > MAX_PENDING_DECISIONS) {
    section.items.push(
      item(
        'auto-evolve:decisions-more',
        `…and ${pendingDecisions.length - MAX_PENDING_DECISIONS} more pending decisions`,
        { target: { kind: 'auto-evolve', view: 'decisions' } }
      )
    )
  }
  return section
}

export function buildWorktreeSection(
  metas: Record<string, WorktreeMeta>,
  now: number,
  idleMs: number
): BotBriefingSection {
  const section: BotBriefingSection = { kind: 'worktrees', items: [] }
  const active = Object.entries(metas).filter(([, meta]) => meta.isArchived !== true)
  const unread = active.filter(([, meta]) => meta.isUnread === true)
  const idleCleanup = active.filter(([, meta]) => {
    if (meta.linkedPR == null) {
      return false
    }
    const lastActivity = typeof meta.lastActivityAt === 'number' ? meta.lastActivityAt : 0
    return lastActivity > 0 && now - lastActivity >= idleMs
  })
  if (unread.length === 0 && idleCleanup.length === 0) {
    section.items.push(item('worktrees:clear', `${active.length} active worktrees, none flagged`))
    return section
  }
  section.items.push(
    item(
      'worktrees:summary',
      `${unread.length} unread active · ${idleCleanup.length} idle with linked PR (archive candidates)`,
      { tone: unread.length > 0 ? 'warning' : 'neutral' }
    )
  )
  for (const [worktreeId, meta] of unread.slice(0, MAX_IDLE_WORKTREE_ITEMS)) {
    section.items.push(
      item(`worktrees:unread:${worktreeId}`, meta.displayName || worktreeId, {
        detail: 'unread activity',
        tone: 'warning',
        target: { kind: 'worktree', worktreeId }
      })
    )
  }
  for (const [worktreeId, meta] of idleCleanup.slice(0, MAX_IDLE_WORKTREE_ITEMS)) {
    const idleDays = Math.floor((now - (meta.lastActivityAt ?? 0)) / (24 * 60 * 60_000))
    section.items.push(
      item(`worktrees:idle:${worktreeId}`, meta.displayName || worktreeId, {
        detail: `linked PR #${meta.linkedPR} · idle ${idleDays}d — verify merged, then archive`,
        tone: 'neutral',
        target: { kind: 'worktree', worktreeId }
      })
    )
  }
  return section
}

function poolAvailability(
  pool: QuotaRoutingPoolStatus,
  now: number
): { available: boolean; detail: string } {
  const { config, snapshot } = pool
  if (snapshot.cooldownUntil != null && snapshot.cooldownUntil > now) {
    return {
      available: false,
      detail: `cooling down until ${localTimeHHMM(snapshot.cooldownUntil)}`
    }
  }
  const capacity = snapshot.maxConcurrency ?? config.maxConcurrency
  if (capacity != null && snapshot.activeInFlight >= capacity) {
    return { available: false, detail: `at capacity (${snapshot.activeInFlight}/${capacity})` }
  }
  return { available: true, detail: `${snapshot.activeInFlight}/${capacity ?? '?'} in flight` }
}

export function buildQuotaSection(
  status: QuotaRoutingStatus | null,
  now: number
): BotBriefingSection {
  const section: BotBriefingSection = { kind: 'quota', items: [] }
  if (!status || !status.configLoaded) {
    section.unavailable = status?.configError ?? 'quota routing not configured'
    return section
  }
  const pools = status.pools ?? []
  if (pools.length === 0) {
    section.items.push(item('quota:empty', 'No quota pools configured'))
    return section
  }
  const available = pools.filter((pool) => poolAvailability(pool, now).available).length
  section.items.push(
    item('quota:summary', `${available}/${pools.length} pools available now`, {
      target: { kind: 'quota-routing' }
    })
  )
  const notable = pools
    .map((pool) => ({ pool, availability: poolAvailability(pool, now) }))
    .filter(({ pool, availability }) => {
      const cooling = !availability.available
      const offPeak = isOffPeakDiscountActive(pool.config.offPeakDiscount, now)
      const discountStarts = pool.config.offPeakDiscount
        ? nextOffPeakActivationMs(pool.config.offPeakDiscount, now)
        : null
      return cooling || offPeak || discountStarts !== null
    })
    .slice(0, MAX_NOTABLE_POOLS)
  for (const { pool, availability } of notable) {
    const parts = [pool.config.label || pool.config.poolId, availability.detail]
    if (isOffPeakDiscountActive(pool.config.offPeakDiscount, now)) {
      parts.push('off-peak discount active')
    } else {
      const next = pool.config.offPeakDiscount
        ? nextOffPeakActivationMs(pool.config.offPeakDiscount, now)
        : null
      if (next !== null) {
        parts.push(`off-peak starts ${localTimeHHMM(next)}`)
      }
    }
    section.items.push(
      item(`quota:pool:${pool.config.poolId}`, parts.join(' · '), {
        tone: availability.available ? 'neutral' : 'warning',
        target: { kind: 'quota-routing' }
      })
    )
  }
  return section
}

export type BotBriefingTaskEntry = {
  taskId: string
  title: string
  status: 'active' | 'paused' | 'done'
  updatedAt: number
}

export function buildBotTasksSection(
  tasks: BotBriefingTaskEntry[],
  now: number,
  staleMs: number
): BotBriefingSection {
  const section: BotBriefingSection = { kind: 'bot-tasks', items: [] }
  const open = tasks.filter((task) => task.status !== 'done')
  const active = open.filter((task) => task.status === 'active')
  const stale = open.filter(
    (task) => task.status === 'paused' && now - task.updatedAt >= staleMs
  )
  section.items.push(
    item(
      'bot-tasks:summary',
      `${active.length} in progress · ${stale.length} paused >7d without updates`,
      {
        tone: stale.length > 0 ? 'warning' : 'neutral',
        target: { kind: 'bot-tasks' }
      }
    )
  )
  for (const task of stale.slice(0, MAX_STALE_TASK_ITEMS)) {
    section.items.push(
      item(`bot-tasks:stale:${task.taskId}`, task.title, {
        detail: `paused · last update ${formatAge(now - task.updatedAt)} ago`,
        tone: 'warning',
        target: { kind: 'bot-tasks' }
      })
    )
  }
  return section
}

/** Read-only scan of each task dir's task.json under <botHome>/tasks.
 *  Mirrors BotContextStore's list semantics without ever writing (no
 *  SCOREBOARD rebuild, no snapshots). */
export async function listBotBriefingTasks(botHome: string): Promise<BotBriefingTaskEntry[]> {
  const tasksDir = path.join(botHome, 'tasks')
  let entries
  try {
    entries = await readdir(tasksDir, { withFileTypes: true })
  } catch {
    return []
  }
  const tasks: BotBriefingTaskEntry[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !botTaskId.safeParse(entry.name).success) {
      continue
    }
    try {
      const raw = await readFile(path.join(tasksDir, entry.name, 'task.json'), 'utf8')
      const parsed = botTask.safeParse(JSON.parse(raw))
      if (parsed.success && parsed.data.taskId === entry.name) {
        tasks.push({
          taskId: parsed.data.taskId,
          title: parsed.data.title,
          status: parsed.data.status,
          updatedAt: parsed.data.updatedAt
        })
      }
    } catch {
      // A half-written or foreign task dir is skipped, never fatal to the briefing.
    }
  }
  return tasks
}

export function renderBriefingMarkdown(briefing: BotBriefing): string {
  const lines: string[] = [
    `# BOT daily briefing — ${briefing.date}`,
    '',
    `_Generated ${new Date(briefing.generatedAt).toISOString()} · deterministic local aggregation, no model calls._`,
    ''
  ]
  const titles: Record<BotBriefingSection['kind'], string> = {
    'auto-evolve': 'Auto Evolve',
    worktrees: 'Worktrees',
    quota: 'Quota Routing',
    'bot-tasks': 'BOT Tasks'
  }
  for (const section of briefing.sections) {
    lines.push(`## ${titles[section.kind]}`)
    if (section.unavailable) {
      lines.push(`- _unavailable: ${section.unavailable}_`)
    } else if (section.items.length === 0) {
      lines.push('- _no items_')
    } else {
      for (const entry of section.items) {
        const detail = entry.detail ? ` — ${entry.detail}` : ''
        lines.push(`- ${entry.title}${detail}`)
      }
    }
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

export class BotBriefingService {
  private readonly deps: BotBriefingServiceDeps
  private readonly now: () => number
  private readonly briefingsDir: string
  private readonly retentionCount: number
  private readonly intervalMs: number
  private readonly retryIntervalMs: number
  private readonly sectionTimeoutMs: number
  private readonly staleTaskMs: number
  private readonly idleWorktreeMs: number
  private readonly autoEvolveWindowMs: number
  private timer: ReturnType<typeof setInterval> | null = null
  private generating: Promise<BotBriefing> | null = null
  private lastAttemptAt = 0
  private lastScheduledDate: string | null = null
  private latest: BotBriefing | null = null
  private latestLoaded = false

  constructor(deps: BotBriefingServiceDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.briefingsDir = deps.briefingsDir ?? path.join(deps.botHome, 'briefings')
    this.retentionCount = deps.retentionCount ?? BOT_BRIEFING_DEFAULT_RETENTION
    this.intervalMs = deps.intervalMs ?? BOT_BRIEFING_DEFAULT_INTERVAL_MS
    this.retryIntervalMs = deps.retryIntervalMs ?? BOT_BRIEFING_DEFAULT_RETRY_MS
    this.sectionTimeoutMs = deps.sectionTimeoutMs ?? BOT_BRIEFING_DEFAULT_SECTION_TIMEOUT_MS
    this.staleTaskMs = deps.staleTaskMs ?? BOT_BRIEFING_STALE_TASK_MS
    this.idleWorktreeMs = deps.idleWorktreeMs ?? BOT_BRIEFING_IDLE_WORKTREE_MS
    this.autoEvolveWindowMs = deps.autoEvolveWindowMs ?? BOT_BRIEFING_AUTO_EVOLVE_WINDOW_MS
  }

  start(): void {
    if (this.timer !== null) {
      return
    }
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
    this.timer.unref?.()
    void this.tick()
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Newest briefing known to this process; falls back to the newest on-disk
   *  structured snapshot so a restart still serves the last briefing. */
  async getLatest(): Promise<BotBriefing | null> {
    if (this.latest !== null) {
      return this.latest
    }
    if (this.latestLoaded) {
      return null
    }
    this.latestLoaded = true
    const file = await this.newestBriefingFile()
    if (!file) {
      return null
    }
    try {
      const parsed = botBriefing.safeParse(
        JSON.parse(await readFile(file.jsonPath, 'utf8'))
      )
      if (parsed.success) {
        this.latest = parsed.data
        return parsed.data
      }
    } catch {
      // Corrupt sidecar: treat as no briefing rather than failing the card.
    }
    return null
  }

  /** Manual refresh or scheduled tick target. Single-flight: concurrent
   *  callers share one aggregation. */
  generate(): Promise<BotBriefing> {
    this.generating ??= this.generateOnce().finally(() => {
      this.generating = null
    })
    return this.generating
  }

  /** One scheduler pass; public so tests can drive it without the interval. */
  async tick(): Promise<void> {
    const now = this.now()
    if (now - this.lastAttemptAt < this.retryIntervalMs) {
      return
    }
    const settings = this.safeSettings()
    if (settings?.botBriefingEnabled === false) {
      return
    }
    const configuredTime = settings?.botBriefingTime?.trim() ?? ''
    const today = localDateKey(now)
    if (configuredTime) {
      const dueAt = localTimeTodayMs(now, configuredTime)
      if (dueAt === null) {
        return
      }
      if (now < dueAt || this.lastScheduledDate === today) {
        return
      }
      // A same-day restart after HH:MM must not regenerate (and re-emit
      // unread for) a briefing that already exists.
      if (await this.briefingExists(today)) {
        this.lastScheduledDate = today
        return
      }
    } else {
      // First-wake-of-day mode: due whenever today's briefing file is absent.
      if (await this.briefingExists(today)) {
        return
      }
    }
    this.lastAttemptAt = now
    try {
      await this.generate()
      this.lastScheduledDate = today
    } catch {
      // Failure is retried after retryIntervalMs; the card's manual refresh
      // path reports the error to the user directly.
    }
  }

  private async generateOnce(): Promise<BotBriefing> {
    const now = this.now()
    const date = localDateKey(now)
    const [autoEvolveSnapshot, quotaStatus, metas, tasks] = await Promise.all([
      this.withSectionTimeout(
        () => this.deps.getAutoEvolveSnapshot?.() ?? Promise.resolve(null),
        null
      ),
      this.withSectionTimeout(
        () => this.deps.getQuotaStatus?.() ?? Promise.resolve(null),
        null
      ),
      Promise.resolve().then(() => this.safeWorktreeMetas()),
      listBotBriefingTasks(this.deps.botHome).catch(
        (): BotBriefingTaskEntry[] => []
      )
    ])
    const briefing: BotBriefing = botBriefing.parse({
      schemaVersion: 1,
      date,
      generatedAt: now,
      sections: [
        buildAutoEvolveSection(autoEvolveSnapshot, now, this.autoEvolveWindowMs),
        buildWorktreeSection(metas, now, this.idleWorktreeMs),
        buildQuotaSection(quotaStatus, now),
        buildBotTasksSection(tasks, now, this.staleTaskMs)
      ]
    })
    await this.writeBriefing(briefing)
    this.latest = briefing
    this.latestLoaded = true
    this.deps.onChanged?.(
      botBriefingChangedEvent.parse({ generatedAt: briefing.generatedAt, date: briefing.date })
    )
    return briefing
  }

  private async withSectionTimeout<T>(
    run: () => Promise<T>,
    fallback: T
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        run(),
        new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(fallback), this.sectionTimeoutMs)
          timer.unref?.()
        })
      ])
    } catch {
      return fallback
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
      }
    }
  }

  private safeSettings(): Pick<GlobalSettings, 'botBriefingEnabled' | 'botBriefingTime'> | null {
    try {
      return this.deps.getSettings()
    } catch {
      return null
    }
  }

  private safeWorktreeMetas(): Record<string, WorktreeMeta> {
    try {
      return this.deps.getWorktreeMetas() ?? {}
    } catch {
      return {}
    }
  }

  private briefingPaths(date: string): { mdPath: string; jsonPath: string } {
    return {
      mdPath: path.join(this.briefingsDir, `${date}.md`),
      jsonPath: path.join(this.briefingsDir, `${date}.json`)
    }
  }

  private async briefingExists(date: string): Promise<boolean> {
    try {
      await stat(this.briefingPaths(date).mdPath)
      return true
    } catch {
      return false
    }
  }

  private async newestBriefingFile(): Promise<{ jsonPath: string } | null> {
    let names: string[]
    try {
      names = await readdir(this.briefingsDir)
    } catch {
      return null
    }
    const dates = names
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
      .map((name) => name.slice(0, 10))
      .sort()
      .toReversed()
    const newest = dates[0]
    return newest ? { jsonPath: path.join(this.briefingsDir, `${newest}.json`) } : null
  }

  private async writeBriefing(briefing: BotBriefing): Promise<void> {
    await mkdir(this.briefingsDir, { recursive: true })
    const { mdPath, jsonPath } = this.briefingPaths(briefing.date)
    await writeFileDurable(
      durableWriteTempPath(mdPath),
      mdPath,
      renderBriefingMarkdown(briefing)
    )
    await writeFileDurable(
      durableWriteTempPath(jsonPath),
      jsonPath,
      `${JSON.stringify(briefing, null, 2)}\n`
    )
    await this.rotateBriefings()
  }

  /** Keep only the newest `retentionCount` briefing dates; both the markdown
   *  archive and the structured sidecar rotate together. */
  private async rotateBriefings(): Promise<void> {
    let names: string[]
    try {
      names = await readdir(this.briefingsDir)
    } catch {
      return
    }
    const dates = [
      ...new Set(
        names
          .filter((name) => /^\d{4}-\d{2}-\d{2}\.(md|json)$/.test(name))
          .map((name) => name.slice(0, 10))
      )
    ].sort()
    const stale = dates.slice(0, Math.max(0, dates.length - this.retentionCount))
    for (const date of stale) {
      await rm(path.join(this.briefingsDir, `${date}.md`), { force: true }).catch(() => {})
      await rm(path.join(this.briefingsDir, `${date}.json`), { force: true }).catch(() => {})
    }
  }
}
