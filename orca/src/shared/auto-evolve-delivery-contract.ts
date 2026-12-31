/**
 * Versioned Auto Evolve delivery policy and request contract (issue #696, AD1).
 *
 * The shared/RPC boundary definition of the project `deliveryPolicy` document
 * and the delivery request a hand or background path must present. It mirrors
 * `swarm/auto_evolve_delivery_policy.py`: both sides evaluate the same
 * sanitized fixture (`swarm/examples/delivery-request-contract-v1.json`), so a
 * divergence here is a wire break, not a test-fixture problem.
 *
 * This module decides nothing about delivery execution: it grants no merge,
 * push or issue closure. Only `policy.allow` is read for authorization;
 * request/receipt members (including anything claiming merge) are never
 * consulted for it.
 */

export const AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION = 1

export const AUTO_EVOLVE_DELIVERY_ALLOW_KEYS = [
  'commit',
  'pushSource',
  'createPr',
  'merge',
  'closeIssue',
  'archiveAfter'
] as const

export type AutoEvolveDeliveryAction = (typeof AUTO_EVOLVE_DELIVERY_ALLOW_KEYS)[number]
export type AutoEvolveDeliveryIntegration = 'pr' | 'local-merge' | 'squash'

export type AutoEvolveDeliveryTarget = {
  repo: string
  remote: string
  branch: string
}

/** Issue #703 (AD8): hand the merge step to the peer Merge Train. Only valid
 *  under `pr` integration with both `allow.merge` and `allow.createPr` —
 *  mirrors `mergeTrain` in `swarm/auto_evolve_delivery_policy.py`. */
export type AutoEvolveDeliveryMergeTrain = {
  plan: string
  stateDir: string
  bearerFile?: string
  scopePolicy?: string
}

export type AutoEvolveDeliveryPolicy = {
  schemaVersion: typeof AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION
  revision: number
  enabled: boolean
  agent: string | null
  model: string | null
  target: AutoEvolveDeliveryTarget | null
  integration: AutoEvolveDeliveryIntegration
  allow: Record<AutoEvolveDeliveryAction, boolean>
  maxConcurrent: number
  maxRetries: number
  /** Optional on the renderer wire: the delivery-policy snapshot omits it so
   *  host paths never reach the renderer; the normalizer always emits it. */
  mergeTrain?: AutoEvolveDeliveryMergeTrain | null
  source: string
}

export type AutoEvolveDeliveryRequest = {
  schemaVersion: typeof AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION
  taskKey: string
  attemptId: string
  reviewedHead: string
  liveHead?: string
  repo: string
  /** Full selector `id:<repoId>::<absolute path>`; a bare path is refused. */
  worktree: string
  target: { remote: string; branch: string }
  requested: AutoEvolveDeliveryAction[]
  agent?: string | null
  model?: string | null
  /** Agent whose model namespace `model` belongs to (TaskWorkbenchDeliverInput.modelAgent). */
  modelAgent?: string | null
}

export type AutoEvolveDeliveryRefusalCode =
  | 'delivery_policy_invalid'
  | 'delivery_policy_unknown_version'
  | 'delivery_policy_unreadable'
  | 'delivery_disabled'
  | 'delivery_target_missing'
  | 'delivery_unknown_version'
  | 'delivery_request_invalid'
  | 'delivery_repo_mismatch'
  | 'delivery_worktree_invalid'
  | 'delivery_worktree_mismatch'
  | 'delivery_target_mismatch'
  | 'delivery_agent_mismatch'
  | 'delivery_model_agent_mismatch'
  | 'delivery_model_mismatch'
  | 'delivery_not_authorized'

/** The ready envelope records the policy version, revision, source and scope
 *  the request was admitted against. */
export type AutoEvolveDeliveryDecision =
  | {
      status: 'ready'
      actions: AutoEvolveDeliveryAction[]
      policy: {
        version: number
        revision: number
        source: string
        integration: AutoEvolveDeliveryIntegration
        allow: Record<AutoEvolveDeliveryAction, boolean>
      }
    }
  | { status: 'refused'; code: AutoEvolveDeliveryRefusalCode }

export class AutoEvolveDeliveryPolicyError extends Error {
  readonly code: string

  constructor(code: string, detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`)
    this.name = 'AutoEvolveDeliveryPolicyError'
    this.code = code
  }
}

const INTEGRATION_MODES: readonly AutoEvolveDeliveryIntegration[] = [
  'pr',
  'local-merge',
  'squash'
]
const HEAD_HEX_LENGTHS = [40, 64]
const HEX = /^[0-9a-f]+$/

function requireCondition(
  condition: unknown,
  code: string,
  detail?: string
): asserts condition {
  if (!condition) {
    throw new AutoEvolveDeliveryPolicyError(code, detail)
  }
}

function text(value: unknown, code: string, detail: string): string {
  requireCondition(typeof value === 'string' && value.trim() !== '', code, detail)
  return value.trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalText(value: unknown, code: string, detail: string): string | null {
  if (value === undefined || value === null) {
    return null
  }
  return text(value, code, detail)
}

function defaultPolicy(): AutoEvolveDeliveryPolicy {
  return {
    schemaVersion: AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
    revision: 0,
    enabled: false,
    agent: null,
    model: null,
    target: null,
    integration: 'pr',
    allow: Object.fromEntries(
      AUTO_EVOLVE_DELIVERY_ALLOW_KEYS.map((key) => [key, false])
    ) as Record<AutoEvolveDeliveryAction, boolean>,
    maxConcurrent: 1,
    maxRetries: 2,
    mergeTrain: null,
    source: 'default'
  }
}

/** Validate and normalize a delivery policy; null/undefined means the manual default. */
export function normalizeAutoEvolveDeliveryPolicy(
  value: unknown,
  source = 'deliveryPolicy'
): AutoEvolveDeliveryPolicy {
  if (value === undefined || value === null) {
    return defaultPolicy()
  }
  requireCondition(isRecord(value), 'delivery_policy_invalid')
  const version = value.schemaVersion
  requireCondition(
    typeof version === 'number' &&
      Number.isInteger(version) &&
      version === AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
    'delivery_policy_unknown_version',
    String(version)
  )
  const revision = value.revision === undefined ? 0 : value.revision
  requireCondition(
    typeof revision === 'number' && Number.isInteger(revision) && revision >= 0,
    'delivery_policy_invalid',
    'revision'
  )
  const enabled = value.enabled === undefined ? false : value.enabled
  requireCondition(typeof enabled === 'boolean', 'delivery_policy_invalid', 'enabled')
  const agent = optionalText(value.agent, 'delivery_policy_invalid', 'agent')
  const model = optionalText(value.model, 'delivery_policy_invalid', 'model')
  requireCondition(
    model === null || agent !== null,
    'delivery_policy_invalid',
    'model without agent'
  )
  let target: AutoEvolveDeliveryTarget | null = null
  if (value.target !== undefined && value.target !== null) {
    requireCondition(isRecord(value.target), 'delivery_policy_invalid', 'target')
    target = {
      repo: text(value.target.repo, 'delivery_policy_invalid', 'target.repo'),
      remote: text(value.target.remote, 'delivery_policy_invalid', 'target.remote'),
      branch: text(value.target.branch, 'delivery_policy_invalid', 'target.branch')
    }
  }
  const integration = value.integration === undefined ? 'pr' : value.integration
  requireCondition(
    typeof integration === 'string' &&
      INTEGRATION_MODES.includes(integration as AutoEvolveDeliveryIntegration),
    'delivery_policy_invalid',
    'integration'
  )
  const rawAllow = value.allow === undefined ? {} : value.allow
  requireCondition(isRecord(rawAllow), 'delivery_policy_invalid', 'allow')
  const unknown = Object.keys(rawAllow).filter(
    (key) => !(AUTO_EVOLVE_DELIVERY_ALLOW_KEYS as readonly string[]).includes(key)
  )
  requireCondition(
    unknown.length === 0,
    'delivery_policy_invalid',
    `unknown allow key: ${unknown.sort().join(',')}`
  )
  const allow = {} as Record<AutoEvolveDeliveryAction, boolean>
  for (const key of AUTO_EVOLVE_DELIVERY_ALLOW_KEYS) {
    const flag = rawAllow[key] === undefined ? false : rawAllow[key]
    requireCondition(typeof flag === 'boolean', 'delivery_policy_invalid', `allow.${key}`)
    allow[key] = flag
  }
  const maxConcurrent = value.maxConcurrent === undefined ? 1 : value.maxConcurrent
  requireCondition(
    typeof maxConcurrent === 'number' &&
      Number.isInteger(maxConcurrent) &&
      maxConcurrent >= 1,
    'delivery_policy_invalid',
    'maxConcurrent'
  )
  const maxRetries = value.maxRetries === undefined ? 2 : value.maxRetries
  requireCondition(
    typeof maxRetries === 'number' && Number.isInteger(maxRetries) && maxRetries >= 0,
    'delivery_policy_invalid',
    'maxRetries'
  )
  const resolvedSource = value.source === undefined ? source : value.source
  requireCondition(
    typeof resolvedSource === 'string' && resolvedSource.trim() !== '',
    'delivery_policy_invalid',
    'source'
  )
  // Mirrors the Python normalizer: the block is coherent only under `pr`
  // integration with both the merge and PR-creation grants.
  let mergeTrain: AutoEvolveDeliveryMergeTrain | null = null
  if (value.mergeTrain !== undefined && value.mergeTrain !== null) {
    requireCondition(isRecord(value.mergeTrain), 'delivery_policy_invalid', 'mergeTrain')
    mergeTrain = {
      plan: text(value.mergeTrain.plan, 'delivery_policy_invalid', 'mergeTrain.plan'),
      stateDir: text(
        value.mergeTrain.stateDir,
        'delivery_policy_invalid',
        'mergeTrain.stateDir'
      )
    }
    for (const optional of ['bearerFile', 'scopePolicy'] as const) {
      const member = value.mergeTrain[optional]
      if (member !== undefined && member !== null) {
        mergeTrain[optional] = text(
          member,
          'delivery_policy_invalid',
          `mergeTrain.${optional}`
        )
      }
    }
    requireCondition(
      integration === 'pr',
      'delivery_policy_invalid',
      'mergeTrain requires pr integration'
    )
    requireCondition(
      allow.merge === true && allow.createPr === true,
      'delivery_policy_invalid',
      'mergeTrain requires allow.merge and allow.createPr'
    )
  }
  return {
    schemaVersion: AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
    revision,
    enabled,
    agent,
    model,
    target,
    integration: integration as AutoEvolveDeliveryIntegration,
    allow,
    maxConcurrent,
    maxRetries,
    mergeTrain,
    source: resolvedSource
  }
}

function hexHead(value: unknown, detail: string): string {
  const normalized = text(value, 'delivery_request_invalid', detail).toLowerCase()
  requireCondition(
    HEAD_HEX_LENGTHS.includes(normalized.length) && HEX.test(normalized),
    'delivery_request_invalid',
    detail
  )
  return normalized
}

function parseWorktree(selector: string): { repoId: string; path: string } {
  requireCondition(selector.startsWith('id:'), 'delivery_worktree_invalid', 'worktree')
  requireCondition(
    !selector.includes('\n') && !selector.includes('\r'),
    'delivery_worktree_invalid',
    'worktree'
  )
  const rest = selector.slice(3)
  const separator = rest.indexOf('::')
  const repoId = separator < 0 ? '' : rest.slice(0, separator).trim()
  const path = separator < 0 ? '' : rest.slice(separator + 2)
  requireCondition(
    repoId !== '' && path.startsWith('/') && path.length > 1,
    'delivery_worktree_invalid',
    'worktree'
  )
  return { repoId, path }
}

type ParsedRequest = {
  taskKey: string
  attemptId: string
  reviewedHead: string
  liveHead: string | null
  repo: string
  worktree: string
  target: { remote: string; branch: string }
  actions: AutoEvolveDeliveryAction[]
  agent: string | null
  model: string | null
  modelAgent: string | null
}

function normalizeRequest(value: unknown): ParsedRequest {
  requireCondition(isRecord(value), 'delivery_request_invalid')
  const version = value.schemaVersion
  requireCondition(
    typeof version === 'number' &&
      Number.isInteger(version) &&
      version === AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
    'delivery_unknown_version',
    String(version)
  )
  const taskKey = text(value.taskKey, 'delivery_request_invalid', 'taskKey')
  const attemptId = text(value.attemptId, 'delivery_request_invalid', 'attemptId')
  const reviewedHead = hexHead(value.reviewedHead, 'reviewedHead')
  const liveHead =
    value.liveHead === undefined || value.liveHead === null
      ? null
      : hexHead(value.liveHead, 'liveHead')
  const repo = text(value.repo, 'delivery_request_invalid', 'repo')
  const worktree = text(value.worktree, 'delivery_worktree_invalid', 'worktree')
  requireCondition(
    isRecord(value.target),
    'delivery_request_invalid',
    'target'
  )
  const remote = text(value.target.remote, 'delivery_request_invalid', 'target.remote')
  const branch = text(value.target.branch, 'delivery_request_invalid', 'target.branch')
  requireCondition(
    Array.isArray(value.requested) && value.requested.length > 0,
    'delivery_request_invalid',
    'requested'
  )
  const actions: AutoEvolveDeliveryAction[] = []
  for (const item of value.requested) {
    requireCondition(
      typeof item === 'string' &&
        (AUTO_EVOLVE_DELIVERY_ALLOW_KEYS as readonly string[]).includes(item),
      'delivery_request_invalid',
      'requested'
    )
    requireCondition(
      !actions.includes(item as AutoEvolveDeliveryAction),
      'delivery_request_invalid',
      'requested duplicate'
    )
    actions.push(item as AutoEvolveDeliveryAction)
  }
  return {
    taskKey,
    attemptId,
    reviewedHead,
    liveHead,
    repo,
    worktree,
    target: { remote, branch },
    actions,
    agent: optionalText(value.agent, 'delivery_request_invalid', 'agent'),
    model: optionalText(value.model, 'delivery_request_invalid', 'model'),
    modelAgent: optionalText(value.modelAgent, 'delivery_request_invalid', 'modelAgent')
  }
}

function refused(code: AutoEvolveDeliveryRefusalCode): AutoEvolveDeliveryDecision {
  return { status: 'refused', code }
}

/**
 * Decide whether one delivery request may start under one policy. Unknown
 * request/receipt members are ignored: a receipt carries coordinates, never an
 * authorization the policy does not grant.
 */
export function evaluateAutoEvolveDeliveryRequest(
  policy: unknown,
  request: unknown
): AutoEvolveDeliveryDecision {
  let normalized: AutoEvolveDeliveryPolicy
  try {
    normalized = normalizeAutoEvolveDeliveryPolicy(policy)
  } catch (error) {
    if (!(error instanceof AutoEvolveDeliveryPolicyError)) {
      throw error
    }
    const code =
      error.code === 'delivery_policy_unknown_version' ||
      error.code === 'delivery_policy_unreadable'
        ? (error.code as AutoEvolveDeliveryRefusalCode)
        : 'delivery_policy_invalid'
    return refused(code)
  }
  if (!normalized.enabled) {
    return refused('delivery_disabled')
  }
  if (normalized.target === null) {
    return refused('delivery_target_missing')
  }
  let parsed: ParsedRequest
  try {
    parsed = normalizeRequest(request)
  } catch (error) {
    if (!(error instanceof AutoEvolveDeliveryPolicyError)) {
      throw error
    }
    return refused(error.code as AutoEvolveDeliveryRefusalCode)
  }
  if (parsed.repo !== normalized.target.repo) {
    return refused('delivery_repo_mismatch')
  }
  let repoId: string
  try {
    repoId = parseWorktree(parsed.worktree).repoId
  } catch (error) {
    if (!(error instanceof AutoEvolveDeliveryPolicyError)) {
      throw error
    }
    return refused(error.code as AutoEvolveDeliveryRefusalCode)
  }
  if (repoId !== parsed.repo) {
    return refused('delivery_worktree_mismatch')
  }
  if (
    parsed.target.remote !== normalized.target.remote ||
    parsed.target.branch !== normalized.target.branch
  ) {
    return refused('delivery_target_mismatch')
  }
  if (normalized.agent !== null && parsed.agent !== normalized.agent) {
    return refused('delivery_agent_mismatch')
  }
  if (parsed.model !== null && parsed.agent === null) {
    return refused('delivery_model_agent_mismatch')
  }
  if (parsed.modelAgent !== null && parsed.modelAgent !== parsed.agent) {
    return refused('delivery_model_agent_mismatch')
  }
  if (normalized.model !== null && parsed.model !== normalized.model) {
    return refused('delivery_model_mismatch')
  }
  for (const action of parsed.actions) {
    if (!normalized.allow[action]) {
      return refused('delivery_not_authorized')
    }
  }
  return {
    status: 'ready',
    actions: parsed.actions,
    policy: {
      version: normalized.schemaVersion,
      revision: normalized.revision,
      source: normalized.source,
      integration: normalized.integration,
      allow: { ...normalized.allow }
    }
  }
}
