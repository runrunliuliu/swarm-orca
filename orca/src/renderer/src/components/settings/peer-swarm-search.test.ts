import { describe, expect, it } from 'vitest'
import {
  getPeerSwarmPaneSearchEntries,
  matchesPeerLegacyImportSearch
} from './peer-swarm-search'
import { matchesSettingsSearch } from './settings-search'

describe('Peer Swarm settings search', () => {
  it('opens the collapsed legacy import only for a query that hits it', () => {
    // Why: the document is closed by default, so the disclosure has to be opened by whatever search
    // hit landed on it — but an empty query must not open it, or every visit starts expanded.
    expect(matchesPeerLegacyImportSearch('legacy import')).toBe(true)
    expect(matchesPeerLegacyImportSearch('   ')).toBe(false)
    expect(matchesPeerLegacyImportSearch('check again')).toBe(false)
  })

  it('keeps the host policy findable through its own words', () => {
    expect(matchesSettingsSearch('host policy', getPeerSwarmPaneSearchEntries())).toBe(true)
    expect(
      matchesSettingsSearch('archive root', getPeerSwarmPaneSearchEntries())
    ).toBe(true)
  })
})
