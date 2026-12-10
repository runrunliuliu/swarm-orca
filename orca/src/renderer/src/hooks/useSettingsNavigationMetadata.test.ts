import { describe, expect, it } from 'vitest'
import { buildSettingsNavigationMetadata } from './useSettingsNavigationMetadata'
import type { Repo } from '../../../shared/repo-types'
import { getCodexTerminalServerIsolationTitle } from '../components/settings/codex-terminal-server-isolation-copy'

const repo = {
  id: 'repo-1',
  path: '/repo',
  displayName: 'Repo',
  badgeColor: '#000',
  addedAt: 0
} satisfies Repo

type BuildOptions = Parameters<typeof buildSettingsNavigationMetadata>[0]

function build(overrides: Partial<BuildOptions> = {}) {
  return buildSettingsNavigationMetadata({
    isMac: false,
    isWindows: false,
    isWebClient: false,
    isDev: false,
    isLinearConnected: false,
    repos: [repo],
    ...overrides
  })
}

function ids(overrides: Partial<BuildOptions> = {}): string[] {
  return build(overrides).map((section) => section.id)
}

function titlesFor(overrides: Partial<BuildOptions>, sectionId: string): string[] {
  const section = build(overrides).find((candidate) => candidate.id === sectionId)
  return section?.searchEntries.map((entry) => entry.title) ?? []
}

describe('settings navigation metadata', () => {
  it('keeps desktop-only panes out of web metadata', () => {
    const webIds = ids({ isWebClient: true })

    expect(webIds).toEqual(expect.arrayContaining(['servers', 'repo-repo-1']))
    for (const id of [
      'browser',
      'ssh',
      'mobile',
      'computer-use',
      'voice',
      'advanced',
      'orca-account',
      'plugins'
    ]) {
      expect(webIds).not.toContain(id)
    }
  })

  it('adds Linear only when the provider is connected, on desktop and web', () => {
    expect(ids()).not.toContain('linear')
    expect(ids({ isLinearConnected: true })).toContain('linear')
    expect(ids({ isWebClient: true, isLinearConnected: true })).toContain('linear')
  })

  it('routes each split pane entry to its own section', () => {
    // Why: #209 split one page into three; a search hit has to land on the page
    // that renders the row, not on a sibling that hides it.
    const orchestration = titlesFor({}, 'orchestration')

    expect(orchestration).toContain('Nested worker depth')
    expect(orchestration).not.toContain('Swarm Coordinator launch terms')
    expect(orchestration).not.toContain('Peer execution host policy')
    expect(orchestration).not.toContain('Peer trial launch profile')
    // The web pane hides the nested depth row, so web metadata must not index it.
    expect(titlesFor({ isWebClient: true }, 'orchestration')).not.toContain('Nested worker depth')
    expect(titlesFor({}, 'swarm-coordinator')).toContain('Swarm Coordinator launch terms')
    expect(titlesFor({}, 'peer-swarm')).toEqual(
      expect.arrayContaining(['Peer execution host policy', 'Peer trial launch profile'])
    )
  })

  it('lists the host-only Codex server setting in desktop Agents search only', () => {
    expect(titlesFor({}, 'agents')).toContain(getCodexTerminalServerIsolationTitle())
    expect(titlesFor({ isWebClient: true }, 'agents')).not.toContain(
      getCodexTerminalServerIsolationTitle()
    )
  })

  it('keeps the Browser shortcut searchable only when the runtime can create one', () => {
    const capable = titlesFor(
      {
        isWebClient: true,
        managedBrowserCreationEnabled: true,
        mobileEmulatorCreationEnabled: false
      },
      'shortcuts'
    )
    expect(capable).toContain('New browser tab')
    expect(capable).not.toContain('New mobile emulator tab')
    expect(titlesFor({ isWebClient: true }, 'shortcuts')).not.toContain('New browser tab')
  })

  // Each row gates the same four runtime entries on a different host flag, so
  // one table replaces five near-identical tests.
  const windowsHostCases = [
    {
      name: 'non-Windows host',
      overrides: {},
      agentRuntime: false,
      projectRuntime: false,
      defaultShell: false,
      repoRuntime: false
    },
    {
      name: 'local Windows host',
      overrides: { isWindows: true },
      agentRuntime: true,
      projectRuntime: true,
      defaultShell: true,
      repoRuntime: true
    },
    {
      name: 'remote Windows terminal host',
      overrides: { isWindowsTerminalHost: true },
      agentRuntime: false,
      projectRuntime: false,
      defaultShell: true,
      repoRuntime: true
    },
    {
      name: 'Windows desktop without a Windows terminal host',
      overrides: { isWindows: true, isWindowsTerminalHost: false },
      agentRuntime: true,
      projectRuntime: true,
      defaultShell: false,
      repoRuntime: false
    }
  ]

  it.each(windowsHostCases)(
    'indexes Windows-host runtime settings on a $name',
    ({ overrides, agentRuntime, projectRuntime, defaultShell, repoRuntime }) => {
      const expectTitle = (sectionId: string, title: string, present: boolean): void => {
        if (present) {
          expect(titlesFor(overrides, sectionId)).toContain(title)
        } else {
          expect(titlesFor(overrides, sectionId)).not.toContain(title)
        }
      }

      expectTitle('agents', 'Agent Runtime', agentRuntime)
      expectTitle('general', 'Default Project Runtime', projectRuntime)
      expectTitle('terminal', 'Default Shell', defaultShell)
      expectTitle('repo-repo-1', 'Project Runtime', repoRuntime)
    }
  )

  // Note: this exercises the isDev parameter and isWebClient branches only.
  // Production safety rests on the hard `import.meta.env.DEV` term in the
  // builder, which is compile-time-inlined per build and cannot be flipped from
  // a test (vitest always runs with DEV=true) — don't mistake this for full
  // prod-gate coverage. The bundle exclusion is what guarantees prod safety.
  it('shows Dev tools only in desktop development metadata', () => {
    expect(ids()).not.toContain('dev')
    expect(ids({ isDev: true })).toContain('dev')
    expect(ids({ isDev: true, isWebClient: true })).not.toContain('dev')
  })

  it('renders one repo nav section per project even across execution hosts', () => {
    const gitRemote = {
      canonicalKey: 'gitlab.com/acme/app',
      remoteName: 'origin',
      remoteUrl: 'git@gitlab.com:acme/app.git'
    }
    const sections = build({
      repos: [
        {
          id: 'local-1',
          path: '/a',
          displayName: 'App',
          badgeColor: '#000',
          addedAt: 0,
          gitRemoteIdentity: gitRemote
        },
        {
          id: 'remote-9',
          path: '/b',
          displayName: 'App',
          badgeColor: '#000',
          addedAt: 0,
          gitRemoteIdentity: gitRemote,
          executionHostId: 'runtime:home-mac'
        }
      ]
    })

    const repoSections = sections.filter((section) => section.id.startsWith('repo-'))
    expect(repoSections).toHaveLength(1)
    expect(repoSections[0].id).toBe('repo-local-1')
  })

  it('keeps macOS permissions mac-only', () => {
    expect(ids({ isMac: false })).not.toContain('developer-permissions')
    expect(ids({ isMac: true })).toContain('developer-permissions')
  })
})
