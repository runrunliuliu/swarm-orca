import { translate } from '@/i18n/i18n'

/**
 * The nine action labels, one literal call each.
 *
 * Written out rather than generated from a key table: the localization extractor reads the
 * key/fallback pairs at translate call sites, so a computed key would leave nine entries in the
 * catalog that no extractor can attribute and no reviewer can grep for.
 */

export type SwarmLaunchTermPermissionKey =
  | 'deliver'
  | 'openPullRequest'
  | 'merge'
  | 'mergeTargetBranch'
  | 'publishControlPlane'
  | 'switchControlPlanePointer'
  | 'restartService'
  | 'startIsolatedDevRuntime'
  | 'productionRuntimeContrast'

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
