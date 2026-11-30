import { translate } from '@/i18n/i18n'
import type { SwarmTermGrantField } from './swarm-launch-terms-form-parts'

/**
 * The nine action labels, one literal call each.
 *
 * Written out rather than generated from a key table: the localization extractor reads the
 * key/fallback pairs at translate call sites, so a computed key would leave nine entries in the
 * catalog that no extractor can attribute and no reviewer can grep for.
 */

/**
 * The eight grant rows plus the target-branch field that a merge names.
 *
 * Why derived: the grant names already exist as `GRANT_FIELDS` (and its `SwarmTermGrantField`), so
 * writing them out again here made a third list that could drift from the form's.
 */
export type SwarmLaunchTermPermissionKey = SwarmTermGrantField | 'mergeTargetBranch'

export function getSwarmLaunchTermPermissionLabel(key: SwarmLaunchTermPermissionKey): string {
  switch (key) {
    case 'deliver':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsPermissionDeliver',
        'Delivery only'
      )
    case 'openPullRequest':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsPermissionOpenPr',
        'Open a pull request'
      )
    case 'merge':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsPermissionMerge',
        'Merge'
      )
    case 'mergeTargetBranch':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsPermissionMergeTarget',
        'Merge target branch'
      )
    case 'publishControlPlane':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsPermissionPublishControlPlane',
        'Publish the control plane'
      )
    case 'switchControlPlanePointer':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsPermissionSwitchControlPlanePointer',
        'Switch the control-plane pointer'
      )
    case 'restartService':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsPermissionRestartService',
        'Restart a service'
      )
    case 'startIsolatedDevRuntime':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsPermissionStartDevRuntime',
        'Start an isolated dev runtime'
      )
    case 'productionRuntimeContrast':
      return translate(
        'auto.components.settings.OrchestrationPane.swarmLaunchTermsPermissionProductionRuntimeContrast',
        'Contrast operations on a production runtime'
      )
  }
}
