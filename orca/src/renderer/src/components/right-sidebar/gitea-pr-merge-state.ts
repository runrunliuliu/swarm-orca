import type { HostedReviewInfo } from '../../../../shared/hosted-review'
import { translate } from '@/i18n/i18n'

type GiteaPRMergeStateReview = Pick<HostedReviewInfo, 'state' | 'status' | 'mergeable'>

type MergePresentation = {
  label: string
  tooltip: string
  directMergeAvailable: boolean
}

export function presentGiteaPRMergeState(review: GiteaPRMergeStateReview): MergePresentation {
  if (review.state === 'merged') {
    return {
      label: translate('auto.components.right.sidebar.gitea.pr.merge.state.merged', 'Merged'),
      tooltip: translate(
        'auto.components.right.sidebar.gitea.pr.merge.state.mergedTooltip',
        'This pull request is already merged'
      ),
      directMergeAvailable: false
    }
  }
  if (review.state === 'closed') {
    return {
      label: translate('auto.components.right.sidebar.gitea.pr.merge.state.closed', 'Closed'),
      tooltip: translate(
        'auto.components.right.sidebar.gitea.pr.merge.state.closedTooltip',
        'This pull request is closed'
      ),
      directMergeAvailable: false
    }
  }
  if (review.state === 'draft') {
    return {
      label: translate('auto.components.right.sidebar.gitea.pr.merge.state.draft', 'Draft'),
      tooltip: translate(
        'auto.components.right.sidebar.gitea.pr.merge.state.draftTooltip',
        'This pull request is still a draft'
      ),
      directMergeAvailable: false
    }
  }
  if (review.mergeable === 'CONFLICTING') {
    return {
      label: translate(
        'auto.components.right.sidebar.gitea.pr.merge.state.conflicts',
        'Conflicts'
      ),
      tooltip: translate(
        'auto.components.right.sidebar.gitea.pr.merge.state.conflictsTooltip',
        'Gitea reports merge conflicts'
      ),
      directMergeAvailable: false
    }
  }
  if (review.status === 'failure') {
    return {
      label: translate(
        'auto.components.right.sidebar.gitea.pr.merge.state.checksFailed',
        'Checks failed'
      ),
      tooltip: translate(
        'auto.components.right.sidebar.gitea.pr.merge.state.checksFailedTooltip',
        'Some commit status checks failed'
      ),
      directMergeAvailable: true
    }
  }
  if (review.status === 'pending') {
    return {
      label: translate(
        'auto.components.right.sidebar.gitea.pr.merge.state.checksPending',
        'Checks pending'
      ),
      tooltip: translate(
        'auto.components.right.sidebar.gitea.pr.merge.state.checksPendingTooltip',
        'Commit status checks are still running'
      ),
      directMergeAvailable: true
    }
  }
  return {
    label: translate(
      'auto.components.right.sidebar.gitea.pr.merge.state.ableToMerge',
      'Able to merge'
    ),
    tooltip: translate(
      'auto.components.right.sidebar.gitea.pr.merge.state.ableToMergeTooltip',
      'Gitea says this pull request can merge'
    ),
    directMergeAvailable: true
  }
}
