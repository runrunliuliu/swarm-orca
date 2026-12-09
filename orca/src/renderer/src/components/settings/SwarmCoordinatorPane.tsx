import { SearchableSetting } from './SearchableSetting'
import { getSwarmCoordinatorPaneSearchEntries } from './swarm-coordinator-search'
import { SwarmLaunchTermsSetting } from './SwarmLaunchTermsSetting'
import type { GlobalSettings } from '../../../../shared/global-settings-types'

type SwarmCoordinatorPaneProps = {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void | Promise<void>
}

/**
 * Settings → Swarm Coordinator (issue #209).
 *
 * The launch authorization a supervised Swarm carries, on its own settings entry: it feeds a
 * different execution path than the Agent-orchestration skill above it, so a user looking for the
 * budget/roots/permission declaration should not have to find it inside a skill-install page.
 */
export function SwarmCoordinatorPane({
  settings,
  updateSettings
}: SwarmCoordinatorPaneProps): React.JSX.Element {
  const searchEntries = getSwarmCoordinatorPaneSearchEntries()

  return (
    <SearchableSetting
      title={searchEntries[0].title}
      description={searchEntries[0].description}
      keywords={searchEntries.flatMap((entry) => entry.keywords ?? [])}
      forceVisible
      className="space-y-5 py-2"
    >
      <SwarmLaunchTermsSetting
        value={settings.swarmLaunchTerms ?? ''}
        structured={settings.swarmLaunchTermsStructured}
        onSave={(patch) => {
          void updateSettings(patch)
        }}
        onClearLegacy={() => {
          void updateSettings({ swarmLaunchTerms: '' })
        }}
      />
    </SearchableSetting>
  )
}
