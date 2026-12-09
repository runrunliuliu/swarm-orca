import { translateSearchKeyword } from './settings-search-keywords'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'
import {
  getSwarmLaunchTermsDescription,
  getSwarmLaunchTermsSearchKeywords,
  getSwarmLaunchTermsTitle
} from './swarm-launch-terms-copy'

const SWARM_LAUNCH_TERMS_SEARCH_ENTRY_ID = 'swarm-launch-terms'

// Why its own catalog: the launch terms moved out of the Orchestration pane (issue #209), so the
// sidebar entry and the pane body must read the same entries or search would route to a page that
// hides the matching row.
const getAllSwarmCoordinatorPaneSearchEntries = createLocalizedCatalog(() => [
  {
    id: SWARM_LAUNCH_TERMS_SEARCH_ENTRY_ID,
    title: getSwarmLaunchTermsTitle(),
    description: getSwarmLaunchTermsDescription(),
    keywords: [
      ...getSwarmLaunchTermsSearchKeywords(),
      ...translateSearchKeyword(
        'auto.components.settings.swarmCoordinator.search.swarmCoordinator',
        'swarm coordinator'
      )
    ]
  }
])

export function getSwarmCoordinatorPaneSearchEntries() {
  return getAllSwarmCoordinatorPaneSearchEntries()
}
