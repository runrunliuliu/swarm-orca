import {
  AUTO_EVOLVE_DELIVERY_ALLOW_KEYS,
  AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
  type AutoEvolveDeliveryAction,
  type AutoEvolveDeliveryIntegration,
  type AutoEvolveDeliveryPolicy
} from '../../../../shared/auto-evolve-delivery-contract'
import type {
  AutoEvolveDeliveryPolicyEntry,
  AutoEvolveDeliveryPolicyInput
} from '../../../../shared/auto-evolve-center-types'
import type { TaskWorkbenchDeliverModelField } from '@/lib/task-workbench/task-workbench-deliver-model-field'

/**
 * AD2 (issue #697): the editable draft behind the Center's per-project
 * delivery settings. The draft mirrors the `delivery-save` wire input —
 * `revision`/`source` stay server-owned — and every helper here is pure so
 * the agent/model compatibility rules are testable without React.
 */
export type AutoEvolveDeliveryDraft = {
  enabled: boolean
  /** Launch-id agent; kept as a plain string so a stored policy naming an
   *  agent this host no longer detects still round-trips instead of being
   *  silently dropped on the next save. */
  agent: string | null
  /** Launch-id model for `agent`; null means "Agent default". Model ids are
   *  agent-scoped, so switching `agent` always clears this (see
   *  `autoEvolveDeliveryDraftForAgent`). */
  model: string | null
  remote: string
  branch: string
  integration: AutoEvolveDeliveryIntegration
  allow: Record<AutoEvolveDeliveryAction, boolean>
  maxConcurrent: number
  maxRetries: number
}

/** The worktree-facing repo id a policy `target.repo` must carry: the Center
 *  selector `id:<repoId>` minus the `id:` prefix (mirrors `_parse_worktree`
 *  in `swarm/auto_evolve_delivery_policy.py`). */
export function autoEvolveDeliveryRepoId(repo: string): string {
  return repo.startsWith('id:') ? repo.slice(3) : repo
}

export function autoEvolveDeliveryDraftFromPolicy(
  policy: AutoEvolveDeliveryPolicy | null
): AutoEvolveDeliveryDraft {
  // Explicit literal: a new AUTO_EVOLVE_DELIVERY_ALLOW_KEYS entry fails to
  // compile here instead of silently defaulting to false.
  const allow: Record<AutoEvolveDeliveryAction, boolean> = {
    commit: false,
    pushSource: false,
    createPr: false,
    merge: false,
    closeIssue: false,
    archiveAfter: false
  }
  if (policy) {
    for (const key of AUTO_EVOLVE_DELIVERY_ALLOW_KEYS) {
      allow[key] = policy.allow[key] === true
    }
  }
  return {
    enabled: policy?.enabled === true,
    agent: policy?.agent ?? null,
    model: policy?.model ?? null,
    remote: policy?.target?.remote ?? 'origin',
    branch: policy?.target?.branch ?? '',
    integration: policy?.integration ?? 'pr',
    allow,
    maxConcurrent: policy?.maxConcurrent ?? 1,
    maxRetries: policy?.maxRetries ?? 2
  }
}

/** Agent switch: a model id belongs to one agent's namespace, so a different
 *  agent can never inherit it (same rule as the Deliver launch, issue #244). */
export function autoEvolveDeliveryDraftForAgent(
  draft: AutoEvolveDeliveryDraft,
  agent: string | null
): AutoEvolveDeliveryDraft {
  if (agent === draft.agent) {
    return draft
  }
  return { ...draft, agent, model: null }
}

/** Draft → wire input. An incomplete target (blank remote or branch) saves as
 *  `target: null`, which the contract evaluates as `delivery_target_missing`
 *  — the fix entry points at the fields, not a hidden default. */
export function autoEvolveDeliveryDraftToInput(
  draft: AutoEvolveDeliveryDraft,
  repo: string
): AutoEvolveDeliveryPolicyInput {
  const remote = draft.remote.trim()
  const branch = draft.branch.trim()
  return {
    schemaVersion: AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
    enabled: draft.enabled,
    agent: draft.agent,
    model: draft.agent === null ? null : draft.model,
    target:
      remote !== '' && branch !== ''
        ? { repo: autoEvolveDeliveryRepoId(repo), remote, branch }
        : null,
    integration: draft.integration,
    allow: { ...draft.allow },
    maxConcurrent: draft.maxConcurrent,
    maxRetries: draft.maxRetries
  }
}

/** Whether the draft's model choice is currently provable against the
 *  executing host's model field for `draft.agent`. */
export type AutoEvolveDeliveryModelValidity =
  | 'not-applicable' // agent has no model field, or model is unset
  | 'checking' // field still loading
  | 'unverified' // host read failed — cannot prove membership
  | 'valid'
  | 'invalid' // ready options exist and the model is not one of them

export function autoEvolveDeliveryModelValidity(
  draft: AutoEvolveDeliveryDraft | null,
  field: TaskWorkbenchDeliverModelField | null | undefined
): AutoEvolveDeliveryModelValidity {
  const model = draft?.model?.trim()
  if (!model || draft?.agent == null) {
    return 'not-applicable'
  }
  if (field === undefined) {
    return 'checking'
  }
  if (field === null) {
    // The agent's catalog cannot apply a launch-time model: a persisted
    // policy model would be silently dropped, so it is a fix entry.
    return 'invalid'
  }
  if (field.state === 'loading') {
    return 'checking'
  }
  if (field.state === 'error') {
    return 'unverified'
  }
  return field.options.some((option) => option.id === model) ? 'valid' : 'invalid'
}

export type AutoEvolveDeliveryFixEntry = {
  id:
    | 'policy-error'
    | 'target-missing'
    | 'model-invalid'
    | 'model-unverified'
    | 'agent-missing'
  message: string
}

/** The problems a saved-or-draft policy still has, rendered as fix entries.
 *  `policy === null` means the stored document itself failed to parse. */
export function autoEvolveDeliveryFixEntries(
  entry: AutoEvolveDeliveryPolicyEntry,
  draft: AutoEvolveDeliveryDraft | null,
  modelValidity: AutoEvolveDeliveryModelValidity
): AutoEvolveDeliveryFixEntry[] {
  const fixes: AutoEvolveDeliveryFixEntry[] = []
  if (entry.error) {
    fixes.push({
      id: 'policy-error',
      message: `Stored delivery policy failed to parse (${entry.error}); saving a new policy replaces it.`
    })
  }
  const effective = draft ?? autoEvolveDeliveryDraftFromPolicy(entry.policy)
  if (effective.enabled) {
    const targetMissing = draft
      ? draft.remote.trim() === '' || draft.branch.trim() === ''
      : entry.policy?.target == null
    if (targetMissing) {
      fixes.push({
        id: 'target-missing',
        message: 'Auto delivery is enabled but no target branch is configured.'
      })
    }
    if (effective.agent === null && effective.model !== null) {
      fixes.push({
        id: 'agent-missing',
        message: 'A model is pinned without an agent; the contract refuses it.'
      })
    }
  }
  if (modelValidity === 'invalid') {
    fixes.push({
      id: 'model-invalid',
      message: 'The configured model is not in the current options for this agent.'
    })
  } else if (modelValidity === 'unverified') {
    fixes.push({
      id: 'model-unverified',
      message: 'The host model list could not be read; the configured model is unverified.'
    })
  }
  return fixes
}
