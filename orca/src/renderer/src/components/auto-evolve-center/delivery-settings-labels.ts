import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveDeliveryAction,
  AutoEvolveDeliveryIntegration
} from '../../../../shared/auto-evolve-delivery-contract'

export function deliveryAllowLabel(action: AutoEvolveDeliveryAction): string {
  switch (action) {
    case 'commit':
      return translate('auto.components.auto-evolve-center.delivery.allow.commit', 'Commit')
    case 'pushSource':
      return translate(
        'auto.components.auto-evolve-center.delivery.allow.pushSource',
        'Push source branch'
      )
    case 'createPr':
      return translate('auto.components.auto-evolve-center.delivery.allow.createPr', 'Create PR')
    case 'merge':
      return translate('auto.components.auto-evolve-center.delivery.allow.merge', 'Merge')
    case 'closeIssue':
      return translate(
        'auto.components.auto-evolve-center.delivery.allow.closeIssue',
        'Close issue'
      )
    case 'archiveAfter':
      return translate(
        'auto.components.auto-evolve-center.delivery.allow.archiveAfter',
        'Archive after delivery'
      )
  }
}

export function deliveryIntegrationLabel(mode: AutoEvolveDeliveryIntegration): string {
  switch (mode) {
    case 'pr':
      return translate('auto.components.auto-evolve-center.delivery.integration.pr', 'Pull request')
    case 'local-merge':
      return translate(
        'auto.components.auto-evolve-center.delivery.integration.localMerge',
        'Local merge'
      )
    case 'squash':
      return translate('auto.components.auto-evolve-center.delivery.integration.squash', 'Squash')
  }
}
