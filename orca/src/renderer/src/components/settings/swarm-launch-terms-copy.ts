import { translate } from '@/i18n/i18n'
import { translateSearchKeyword } from './settings-search-keywords'
import { MAX_SWARM_TERM_ATTEMPTS } from '../../../../shared/swarm-launch-terms'

export function getSwarmLaunchTermsTitle(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsTitle',
    'Swarm Coordinator launch terms'
  )
}

export function getSwarmLaunchTermsDescription(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsDescription',
    'The authorization a Coordinator launch carries: budget, deadline, attempts, writable roots and which actions are allowed. Only what you fill in is authorized. These are declarations the brief states and the grant records — not a budget interceptor or a filesystem sandbox. Left empty, the brief keeps asking for them before it starts.'
  )
}

export function getSwarmLaunchTermsPlaceholder(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsPlaceholder',
    'Anything the fields above do not cover, in your own words.'
  )
}

export function getSwarmLaunchTermsSupplementLabel(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsSupplement',
    'Supplement (adds to the fields, never overrides them)'
  )
}

export function getSwarmLaunchTermsGroupBudget(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsGroupBudget',
    'Budget and limits'
  )
}

export function getSwarmLaunchTermsGroupRoots(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsGroupRoots',
    'Writable scope'
  )
}

export function getSwarmLaunchTermsGroupPermissions(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsGroupPermissions',
    'Action grants'
  )
}

export function getSwarmLaunchTermsBudgetLabel(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsBudgetLabel',
    'Spend'
  )
}

export function getSwarmLaunchTermsBudgetUnlimited(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsBudgetUnlimited',
    'Explicitly unlimited'
  )
}

export function getSwarmLaunchTermsBudgetUsdCap(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsBudgetUsdCap',
    'USD cap'
  )
}

export function getSwarmLaunchTermsBudgetAmountLabel(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsBudgetAmount',
    'USD amount'
  )
}

export function getSwarmLaunchTermsBudgetHelp(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsBudgetHelp',
    'A cap in USD, or an explicit unlimited. Not choosing is its own state and is sent as not authorized.'
  )
}

export function getSwarmLaunchTermsDeadlineLabel(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsDeadlineLabel',
    'Deadline'
  )
}

export function getSwarmLaunchTermsDeadlineHelp(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsDeadlineHelp',
    'Recorded with the timezone of this device so the host reads the same instant. A deadline in the past is refused.'
  )
}

export function getSwarmLaunchTermsAttemptsLabel(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsAttemptsLabel',
    'Attempts per Task'
  )
}

export function getSwarmLaunchTermsAttemptsHelp(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsAttemptsHelp',
    'A whole number from 1 to {{value0}}, counting the first attempt. Concurrency is not here: max_workers stays the single value the launch asks for.',
    { value0: String(MAX_SWARM_TERM_ATTEMPTS) }
  )
}

export function getSwarmLaunchTermsRootDevWorktree(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsRootDevWorktree',
    'Development worktree'
  )
}

export function getSwarmLaunchTermsRootEvidenceArchive(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsRootEvidenceArchive',
    'Evidence archive'
  )
}

export function getSwarmLaunchTermsRootLedger(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsRootLedger',
    'Ledger'
  )
}

export function getSwarmLaunchTermsRootExtra(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsRootExtra',
    'Additional roots, one per line'
  )
}

export function getSwarmLaunchTermsRootsHelp(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsRootsHelp',
    'Absolute paths on the host that will run the agents, not on this device. An archive directory is never inferred from the working directory.'
  )
}

export function getSwarmLaunchTermsPermissionsHelp(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsPermissionsHelp',
    'Nothing is granted by default: unanswered is not permission. Delivery, pull request and merge are separate answers, and a merge names its target branch.'
  )
}

export function getSwarmLaunchTermsControlPlaneNote(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsControlPlaneNote',
    'Choosing a control plane is not part of these terms. What you write here travels in the launch brief only; it is not injected into the agent environment, and a path existing on disk means neither readiness nor authorization.'
  )
}

export function getSwarmLaunchTermsGrantUnset(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsGrantUnset',
    'Not confirmed'
  )
}

export function getSwarmLaunchTermsGrantForbid(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsGrantForbid',
    'Forbidden'
  )
}

export function getSwarmLaunchTermsGrantAllow(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsGrantAllow',
    'Allowed'
  )
}

export function getSwarmLaunchTermsPreviewTitle(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsPreviewTitle',
    'Text the brief will carry'
  )
}

export function getSwarmLaunchTermsPreviewEmpty(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsPreviewEmpty',
    'Nothing to preview yet: fill in a field above.'
  )
}

export function getSwarmLaunchTermsLegacyNote(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsLegacyNote',
    'Your older free-text terms are carried into the supplement verbatim. Nothing was guessed into the fields above: save once and the structured value takes precedence.'
  )
}

export function getSwarmLaunchTermsLegacyPersistedNote(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsLegacyPersistedNote',
    'An older free-text record is still stored and is no longer read: the structured value wins. Remove it once you no longer need the copy.'
  )
}

export function getSwarmLaunchTermsClearLegacy(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsClearLegacy',
    'Remove the older free-text record'
  )
}

export function getSwarmLaunchTermsUnsavedNote(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsUnsavedNote',
    'Not saved: fix the item below first. Until then the previously saved terms stay in effect.'
  )
}

export function getSwarmLaunchTermsSearchKeywords(): string[] {
  return [
    ...translateSearchKeyword(
      'auto.components.settings.orchestration.search.21c28ccdf7',
      'coordinator'
    ),
    ...translateSearchKeyword(
      'auto.components.settings.OrchestrationPane.swarmLaunchTermsSearchSwarm',
      'swarm'
    ),
    ...translateSearchKeyword(
      'auto.components.settings.OrchestrationPane.swarmLaunchTermsSearchLaunch',
      'launch'
    ),
    ...translateSearchKeyword(
      'auto.components.settings.OrchestrationPane.swarmLaunchTermsSearchTerms',
      'terms'
    ),
    ...translateSearchKeyword(
      'auto.components.settings.OrchestrationPane.swarmLaunchTermsSearchBudget',
      'budget'
    ),
    ...translateSearchKeyword(
      'auto.components.settings.OrchestrationPane.swarmLaunchTermsSearchMerge',
      'merge'
    ),
    ...translateSearchKeyword(
      'auto.components.settings.OrchestrationPane.swarmLaunchTermsSearchDeploy',
      'deploy'
    ),
    ...translateSearchKeyword(
      'auto.components.settings.OrchestrationPane.swarmLaunchTermsSearchAuthorization',
      'authorization'
    ),
    ...translateSearchKeyword(
      'auto.components.settings.OrchestrationPane.swarmLaunchTermsSearchDeadline',
      'deadline'
    ),
    ...translateSearchKeyword(
      'auto.components.settings.OrchestrationPane.swarmLaunchTermsSearchAttempts',
      'attempts'
    ),
    ...translateSearchKeyword(
      'auto.components.settings.OrchestrationPane.swarmLaunchTermsSearchWritableRoots',
      'writable roots'
    )
  ]
}
