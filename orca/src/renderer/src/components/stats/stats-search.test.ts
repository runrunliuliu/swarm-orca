// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { buildInterfaceSettingsSections } from '@/hooks/settings-navigation-interface-sections'
import { statsSettingsSectionDescription } from '../settings/settings-interface-secondary-section-renderers'
import { matchesSettingsSearch, type SettingsSearchEntry } from '../settings/settings-search'
import { getStatsPaneSearchEntries } from './stats-search'

/**
 * The settings search index for the stats page, from the three places that describe it: the
 * pane's own search entries, the settings section's description, and the sidebar section's
 * description. All three are searchable, so all three must name the sources the page covers
 * (issue #211 P1 added `pi` and Antigravity/`agy`).
 */
function statsSearchEntries(): SettingsSearchEntry[] {
  return [
    ...getStatsPaneSearchEntries(),
    { title: 'Stats & Usage', description: statsSettingsSectionDescription() },
    {
      title: 'Stats & Usage',
      description: buildInterfaceSettingsSections({
        isMac: false,
        isWindows: false,
        isLocalWindowsHost: false,
        isWindowsTerminalHost: false,
        isWebClient: false,
        managedBrowserCreationEnabled: false,
        mobileEmulatorCreationEnabled: false,
        isDev: false,
        isLinearConnected: false,
        repos: []
      }).find((section) => section.id === 'stats')?.description
    }
  ]
}

function hits(query: string): boolean {
  return matchesSettingsSearch(query, statsSearchEntries())
}

afterEach(async () => {
  await setRendererUiLanguage('en')
})

describe('stats search coverage', () => {
  it('finds the stats page by pi, Antigravity and agy', () => {
    // Each of these is the word a user would actually type for the source.
    expect(hits('pi')).toBe(true)
    expect(hits('antigravity')).toBe(true)
    expect(hits('Antigravity')).toBe(true)
    expect(hits('agy')).toBe(true)
  })

  it('keeps every older source findable', () => {
    expect(hits('claude')).toBe(true)
    expect(hits('codex')).toBe(true)
    expect(hits('opencode')).toBe(true)
    expect(hits('muse')).toBe(true)
  })

  it('keeps the non-source keywords the page already answered to', () => {
    for (const query of ['stats', 'usage', 'statistics', 'token', 'tokens', 'cache', 'grok', 'subscription', 'credits']) {
      expect(hits(query)).toBe(true)
    }
  })

  it('finds the same sources under the Chinese catalog', async () => {
    await setRendererUiLanguage('zh')
    // Product names are not translated: the zh description carries them verbatim, so the
    // same queries must still hit after a language switch.
    expect(hits('pi')).toBe(true)
    expect(hits('antigravity')).toBe(true)
    expect(hits('agy')).toBe(true)
    expect(hits('claude')).toBe(true)
    expect(hits('统计')).toBe(true)
    expect(hits('订阅')).toBe(true)
  })
})
