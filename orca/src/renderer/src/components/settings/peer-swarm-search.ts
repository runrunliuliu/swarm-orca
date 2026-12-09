import { translate } from '@/i18n/i18n'
import { translateSearchKeyword } from './settings-search-keywords'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'

const PEER_HOST_POLICY_SEARCH_ENTRY_ID = 'peer-host-policy'
const PEER_LEGACY_PROFILE_SEARCH_ENTRY_ID = 'peer-launch-profile'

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
