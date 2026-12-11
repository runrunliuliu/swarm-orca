import { isTuiAgent } from './tui-agent-config'
import type { TuiAgent } from './tui-agent'

/** Per-agent model override for Deliver sessions (task-workbench §7.11): the
 *  value the confirmation dialog submitted, kept so the next delivery on the
 *  same agent starts from it. A record, not one string, because model ids are
 *  agent-scoped — a Claude alias must never leak into a Codex launch. */
export type DeliveryAgentModels = Partial<Record<TuiAgent, string>>

/** The retired CodeBuddy-only field (commit 45e6c31c), read off unknown
 *  persisted/update payloads during the one migration window. */
export const LEGACY_DELIVERY_CODEBUDDY_MODEL_KEY = 'deliveryCodeBuddyModel'

export function normalizeDeliveryAgentModels(value: unknown): DeliveryAgentModels {
  const normalized: DeliveryAgentModels = {}
  if (!value || typeof value !== 'object') {
    return normalized
  }
  for (const [agent, model] of Object.entries(value)) {
    if (!isTuiAgent(agent) || typeof model !== 'string') {
      continue
    }
    const trimmed = model.trim()
    if (trimmed) {
      normalized[agent] = trimmed
    }
  }
  return normalized
}

/** The legacy scalar as a trimmed model id, or undefined when absent/blank. */
export function readLegacyDeliveryCodeBuddyModel(settings: unknown): string | undefined {
  if (
    !settings ||
    typeof settings !== 'object' ||
    !(LEGACY_DELIVERY_CODEBUDDY_MODEL_KEY in settings)
  ) {
    return undefined
  }
  const value = settings[LEGACY_DELIVERY_CODEBUDDY_MODEL_KEY]
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** Fold the retired CodeBuddy-only value into the per-agent record: an explicit
 *  `deliveryModels.codebuddy` always wins over the migrated scalar. */
export function mergeLegacyDeliveryAgentModels(
  value: unknown,
  legacyCodeBuddyModel: string | undefined
): DeliveryAgentModels {
  const normalized = normalizeDeliveryAgentModels(value)
  if (legacyCodeBuddyModel !== undefined && normalized.codebuddy === undefined) {
    normalized.codebuddy = legacyCodeBuddyModel
  }
  return normalized
}
