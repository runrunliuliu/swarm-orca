import { useAppStore } from '../../store'
import { SearchableSetting } from './SearchableSetting'
import { matchesSettingsSearch } from './settings-search'
import { getPeerSwarmPaneSearchEntries } from './peer-swarm-search'
import { PeerSwarmSetting } from './PeerSwarmSetting'
import type { GlobalSettings } from '../../../../shared/global-settings-types'

type PeerSwarmPaneProps = {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void | Promise<void>
}

/**
 * Settings → Peer Swarm (issue #209).
 *
 * A Page of its own because the content is host configuration, not agent orchestration: the policy
 * shown here belongs to the execution host, and an old launch document is only an import source for
 * a new trial (started from New Workspace → Peer Swarm).
 */
export function PeerSwarmPane({ settings, updateSettings }: PeerSwarmPaneProps): React.JSX.Element {
  const searchQuery = useAppStore((state) => state.settingsSearchQuery)
  const searchEntries = getPeerSwarmPaneSearchEntries()
  if (!matchesSettingsSearch(searchQuery, searchEntries)) {
    return <div />
  }

  return (
    <SearchableSetting
      title={searchEntries[0].title}
      description={searchEntries[0].description}
      keywords={searchEntries.flatMap((entry) => entry.keywords ?? [])}
      forceVisible
      className="space-y-5 py-2"
    >
      <PeerSwarmSetting
        value={settings.peerLaunchProfile ?? ''}
        onSave={(peerLaunchProfile) => {
          void updateSettings({ peerLaunchProfile })
        }}
      />
    </SearchableSetting>
  )
}
