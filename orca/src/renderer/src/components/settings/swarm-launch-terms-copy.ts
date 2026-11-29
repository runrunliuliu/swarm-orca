import { translate } from '@/i18n/i18n'
import { translateSearchKeyword } from './settings-search-keywords'

export function getSwarmLaunchTermsTitle(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsTitle',
    'Swarm Coordinator launch terms'
  )
}

export function getSwarmLaunchTermsDescription(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsDescription',
    'Free text added to the generated Coordinator brief and treated as your explicit authorization, such as a budget, writable roots, or whether merging is allowed. Left empty, the brief keeps asking for those before it starts.'
  )
}

export function getSwarmLaunchTermsPlaceholder(): string {
  return translate(
    'auto.components.settings.OrchestrationPane.swarmLaunchTermsPlaceholder',
    'Budget, writable roots, merge and deploy permission, …'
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
    )
  ]
}
