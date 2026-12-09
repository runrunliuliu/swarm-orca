import { translate } from '@/i18n/i18n'
import { translateSearchKeyword } from './settings-search-keywords'
import { matchesSettingsSearch } from './settings-search'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'

export const PEER_HOST_POLICY_SEARCH_ENTRY_ID = 'peer-host-policy'
export const PEER_LEGACY_PROFILE_SEARCH_ENTRY_ID = 'peer-launch-profile'

const getAllPeerSwarmPaneSearchEntries = createLocalizedCatalog(() => [
  {
    id: PEER_HOST_POLICY_SEARCH_ENTRY_ID,
    title: translate('components.settings.peerSwarm.hostSearchTitle', 'Peer execution host policy'),
    description: translate(
      'components.settings.peerSwarm.hostSearchDescription',
      'The read-only policy the execution host resolves a Peer trial from: repos, workspace roots, scaffold commits, archive root and approved grants. It is shown here so a blocked trial can name what is missing.'
    ),
    keywords: [
      ...translateSearchKeyword('components.settings.peerSwarm.keywordPeer', 'peer'),
      ...translateSearchKeyword('components.settings.peerSwarm.keywordHost', 'host'),
      ...translateSearchKeyword('components.settings.peerSwarm.keywordPolicy', 'policy'),
      ...translateSearchKeyword('components.settings.peerSwarm.keywordArchive', 'archive root'),
      ...translateSearchKeyword('components.settings.peerSwarm.keywordRecheck', 'check again'),
      ...translateSearchKeyword('components.settings.peerSwarm.keywordGrants', 'grants')
    ]
  },
  {
    id: PEER_LEGACY_PROFILE_SEARCH_ENTRY_ID,
    title: translate('components.settings.peerLaunchProfile.title', 'Peer trial launch profile'),
    description: translate(
      'components.settings.peerLaunchProfile.description',
      'The Peer composer reads this document and shows the resolved trial before anything starts. It carries the task, the baseline SHAs, the approved grants, the budget, the absolute deadline and the pinned authorization files; the population size, Board choice, max_workers and time limit are the only values picked per launch.'
    ),
    keywords: [
      ...translateSearchKeyword('components.settings.peerLaunchProfile.keywordPeer', 'peer'),
      ...translateSearchKeyword('components.settings.peerLaunchProfile.keywordProfile', 'profile'),
      ...translateSearchKeyword('components.settings.peerLaunchProfile.keywordBoard', 'board'),
      ...translateSearchKeyword(
        'components.settings.peerSwarm.keywordLegacyImport',
        'legacy import'
      )
    ]
  }
])

export function getPeerSwarmPaneSearchEntries() {
  return getAllPeerSwarmPaneSearchEntries()
}

/**
 * Whether a settings query is a hit for the collapsed legacy-import document.
 *
 * Exported because the disclosure lives one level below the search catalog: the pane keeps the
 * document closed by default, and only a query that matches this entry should open it. An empty
 * query matches every entry, so it is excluded here rather than at the call site.
 */
export function matchesPeerLegacyImportSearch(query: string): boolean {
  if (query.trim().length === 0) {
    return false
  }
  return matchesSettingsSearch(
    query,
    getAllPeerSwarmPaneSearchEntries().filter(
      (entry) => entry.id === PEER_LEGACY_PROFILE_SEARCH_ENTRY_ID
    )
  )
}
