import { translate } from '@/i18n/i18n'
import {
  MAX_SWARM_TERM_ATTEMPTS,
  MAX_SWARM_TERM_USD,
  type SwarmLaunchTermsIssue
} from '../../../../shared/swarm-launch-terms'

/** The issue code plus its offending value, worded for the form. */
export function getSwarmLaunchTermIssueMessage(issue: SwarmLaunchTermsIssue): string {
  const detail = issue.detail ?? ''
  switch (issue.code) {
    case 'budget_amount_invalid':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsIssueBudget',
        'Enter a USD amount above 0 and at most {{value0}}, with at most two decimals.',
        { value0: String(MAX_SWARM_TERM_USD) }
      )
    case 'deadline_format_invalid':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsIssueDeadlineFormat',
        'Pick a date and time with a timezone.'
      )
    case 'deadline_expired':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsIssueDeadlineExpired',
        'That deadline is already in the past.'
      )
    case 'attempts_invalid':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsIssueAttempts',
        'Enter a whole number of attempts from 1 to {{value0}}.',
        { value0: String(MAX_SWARM_TERM_ATTEMPTS) }
      )
    case 'path_not_absolute':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsIssuePath',
        'Use an absolute path on the executing host: {{value0}}',
        { value0: detail }
      )
    case 'merge_target_required':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsIssueMergeTarget',
        'Allowing a merge requires naming its target branch.'
      )
    case 'term_conflict':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsIssueConflict',
        'The supplement contradicts the fields above: {{value0}}. Resolve one of the two — nothing is resolved for you.',
        { value0: detail }
      )
    default:
      return detail
  }
}
