import { getAgentLabel } from '@/lib/agent-catalog'
import { getAgentSessionOptionCatalog } from '../../../../shared/agent-session-option-catalog'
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

export function modelOptionsFor(agent: string): { id: string; label: string }[] {
  const catalog = getAgentSessionOptionCatalog(agent as never)
  return (catalog?.models ?? []).map((model) => ({ id: model.id, label: model.label }))
}

/** Per-model reasoning levels come from Orca's own agent option catalog so
 *  the dropdown cannot offer a level the trusted adapter would reject. */
export function reasoningOptionsFor(
  agent: string,
  modelId: string | null
): { id: string; label: string }[] {
  const catalog = getAgentSessionOptionCatalog(agent as never)
  if (!catalog) {
    return REASONING_FALLBACK
  }
  const model = modelId
    ? catalog.models.find((candidate) => candidate.id === modelId)
    : catalog.models[0]
  const options = model?.options ?? catalog.unknownModelOptions ?? []
  const effort = options.find((option) => option.id === 'effort')
  const choices = effort?.kind.type === 'select' ? effort.kind.choices : undefined
  if (choices && choices.length > 0) {
    return choices.map((choice) => ({ id: String(choice.value), label: choice.label }))
  }
  return REASONING_FALLBACK
}

export function isReasoningSupported(agent: string, modelId: string | null, value: string): boolean {
  if (!value) {
    return false
  }
  return reasoningOptionsFor(agent, modelId).some((option) => option.id === value)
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
