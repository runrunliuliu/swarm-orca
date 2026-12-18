import { getAgentLabel } from '@/lib/agent-catalog'
import { rankCandidates } from '../../../../shared/agent-quota-ranker'
import {
  AUTO_EVOLVE_LAUNCH_SPEC_AGENTS,
  hasAutoEvolveLaunchSpec
} from '../../../../shared/auto-evolve-agent-launch-spec'
import type {
  AgentCandidateConfig,
  QuotaRoutingStatus,
  TaskTier
} from '../../../../shared/agent-quota-routing-types'
import { quotaRoutingCandidateLaunchId } from '../../../../shared/quota-routing-launch-model'
import type { AutoEvolveLiveConfig, AutoEvolveLiveSnapshot } from '../../../../shared/auto-evolve-center-types'

export const REASONING_FALLBACK = [
  { id: 'minimal', label: 'Minimal' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' },
  { id: 'max', label: 'Max' },
  { id: 'ultra', label: 'Ultra' }
]

export type ReviewerOption = { id: string; label: string }

export type ReviewerRoutingSelection = {
  agents: ReviewerOption[]
  modelsFor: (agent: string) => ReviewerOption[]
  effortsFor: (agent: string, model: string | null) => ReviewerOption[]
}

/** The reviewer is a deep-capability consumer: only heavy-tier candidates can
 *  back its model options (#345). */
const REVIEWER_TASK_TIER: TaskTier = 'heavy'

type ReviewerCandidateEntry = {
  candidate: AgentCandidateConfig
  /** Position in the router's own heavy-tier ranking; lower wins. */
  rank: number
  /** Launch-model value carried by `reviewer.model`, or null when the
   *  candidate resolves to the agent default or no launchable id. */
  launchId: string | null
}

function isAgentDefaultValue(value: string): boolean {
  return value.trim().toLowerCase() === 'default'
}

function reviewerLaunchId(
  candidate: AgentCandidateConfig,
  codebuddyLocalModelIds: ReadonlySet<string> | undefined
): string | null {
  const resolved = quotaRoutingCandidateLaunchId(
    candidate.agent,
    candidate,
    codebuddyLocalModelIds
  )
  if ('reason' in resolved) {
    return null
  }
  const id = resolved.id.trim()
  return id.length > 0 && !isAgentDefaultValue(id) ? id : null
}

/** Router order for every configured candidate, computed with the same
 *  shared ranker the service uses — advisory mode, so pool cooldown or
 *  concurrency only reorders, never removes, a configured option. */
function reviewerRankOrder(status: QuotaRoutingStatus): Map<string, number> {
  const order = new Map<string, number>()
  const pools = status.pools.map((entry) => entry.config)
  const poolSnapshots = Object.fromEntries(
    status.pools.map((entry) => [entry.config.poolId, entry.snapshot])
  )
  const decision = rankCandidates({
    pools,
    candidates: status.candidates ?? [],
    poolSnapshots,
    taskTier: REVIEWER_TASK_TIER,
    mode: 'advisory',
    decisionId: 'auto-evolve-reviewer-options'
  })
  decision.rankedCandidates.forEach((row, index) => order.set(row.candidateId, index))
  return order
}

/** Reviewer selectors aligned with quota routing (#345): agents are exactly
 *  the launch-spec set, ordered by the router's heavy-tier recommendation;
 *  models are the launch ids of enabled heavy-tier candidates for that agent
 *  (deduped, router order); efforts are the candidates' configured
 *  `reasoningEffort`, falling back to the backend's effort vocabulary. A
 *  missing/empty routing status degrades to the launch-spec agents with
 *  agent-default-only models — never the generic agent/session catalogs. */
export function reviewerRoutingSelection(
  status: QuotaRoutingStatus | null,
  codebuddyLocalModelIds?: ReadonlySet<string>
): ReviewerRoutingSelection {
  const rankOrder = status ? reviewerRankOrder(status) : new Map<string, number>()
  const entries: ReviewerCandidateEntry[] = (status?.candidates ?? [])
    .map((candidate, configIndex) => ({ candidate, configIndex }))
    .filter(
      ({ candidate }) =>
        candidate.enabled &&
        candidate.allowedTaskTiers.includes(REVIEWER_TASK_TIER) &&
        hasAutoEvolveLaunchSpec(candidate.agent)
    )
    .sort((a, b) => {
      const rankA = rankOrder.get(a.candidate.candidateId) ?? Number.MAX_SAFE_INTEGER
      const rankB = rankOrder.get(b.candidate.candidateId) ?? Number.MAX_SAFE_INTEGER
      return rankA === rankB ? a.configIndex - b.configIndex : rankA - rankB
    })
    .map(({ candidate }) => ({
      candidate,
      rank: rankOrder.get(candidate.candidateId) ?? Number.MAX_SAFE_INTEGER,
      launchId: reviewerLaunchId(candidate, codebuddyLocalModelIds)
    }))

  const bestRankByAgent = new Map<string, number>()
  for (const entry of entries) {
    const current = bestRankByAgent.get(entry.candidate.agent)
    if (current === undefined || entry.rank < current) {
      bestRankByAgent.set(entry.candidate.agent, entry.rank)
    }
  }
  const specIndex = new Map(
    AUTO_EVOLVE_LAUNCH_SPEC_AGENTS.map((agent, index) => [agent, index])
  )
  const agents = [...AUTO_EVOLVE_LAUNCH_SPEC_AGENTS]
    .sort((a, b) => {
      const rankA = bestRankByAgent.get(a) ?? Number.MAX_SAFE_INTEGER
      const rankB = bestRankByAgent.get(b) ?? Number.MAX_SAFE_INTEGER
      return rankA === rankB
        ? (specIndex.get(a) ?? 0) - (specIndex.get(b) ?? 0)
        : rankA - rankB
    })
    .map((agent) => ({ id: agent, label: agentDisplayName(agent) }))

  const entriesFor = (agent: string): ReviewerCandidateEntry[] =>
    entries.filter((entry) => entry.candidate.agent === agent)

  const modelsFor = (agent: string): ReviewerOption[] => {
    const seen = new Set<string>()
    const options: ReviewerOption[] = []
    for (const entry of entriesFor(agent)) {
      const id = entry.launchId
      if (id === null || seen.has(id)) {
        continue
      }
      seen.add(id)
      options.push({ id, label: id })
    }
    return options
  }

  const effortsFor = (agent: string, model: string | null): ReviewerOption[] => {
    const effortLabel = new Map(REASONING_FALLBACK.map((option) => [option.id, option.label]))
    const seen = new Set<string>()
    const options: ReviewerOption[] = []
    for (const entry of entriesFor(agent)) {
      if (model !== null && entry.launchId !== model) {
        continue
      }
      const effort = entry.candidate.reasoningEffort?.trim()
      if (!effort || seen.has(effort) || !effortLabel.has(effort)) {
        continue
      }
      seen.add(effort)
      options.push({ id: effort, label: effortLabel.get(effort) ?? effort })
    }
    return options.length > 0 ? options : [...REASONING_FALLBACK]
  }

  return { agents, modelsFor, effortsFor }
}

export function agentDisplayName(agent: string): string {
  try {
    return getAgentLabel(agent as never)
  } catch {
    return agent
  }
}

/** Same math as the backend: floor + every known new cost; an unknown cost
 *  makes the threshold unknown rather than silently zero. */
export function grossThreshold(config: AutoEvolveLiveConfig): number | null {
  let total = config.efficiency.policy.floor
  for (const kind of ['development', 'analysis', 'review', 'maintenance'] as const) {
    const entry = config.efficiency.newCosts[kind]
    if (entry === 'unknown' || !Number.isFinite(entry.value)) {
      return null
    }
    total += entry.value
  }
  return total
}

export function authorizationPill(snapshot: AutoEvolveLiveSnapshot): {
  tone: 'green' | 'amber' | 'red' | 'neutral'
  label: string
} {
  const state = snapshot.meta.authorization
  switch (state.state) {
    case 'active':
      return { tone: 'green', label: 'Authorized · not paused' }
    case 'paused':
      return { tone: 'amber', label: 'Paused · publishing blocked' }
    case 'expired':
      return { tone: 'red', label: 'Expired · renew explicitly' }
    default:
      return { tone: 'neutral', label: 'Publishing off' }
  }
}

export function formatExpiry(expiresAt: number | null): string {
  if (!expiresAt) {
    return 'Not granted'
  }
  const date = new Date(expiresAt)
  if (Number.isNaN(date.getTime())) {
    return 'Invalid date'
  }
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function formatRunAge(at: number, now: number): string {
  const diff = Math.max(0, now - at)
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) {
    return 'just now'
  }
  if (minutes < 60) {
    return `${minutes}m ago`
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 48) {
    return `${hours}h ago`
  }
  return `${Math.floor(hours / 24)}d ago`
}

export function cloneConfig(config: AutoEvolveLiveConfig): AutoEvolveLiveConfig {
  return JSON.parse(JSON.stringify(config)) as AutoEvolveLiveConfig
}
