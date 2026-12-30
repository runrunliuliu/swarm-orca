import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as osModule from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { homedirMock } = vi.hoisted(() => ({
  homedirMock: vi.fn<() => string>()
}))

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof osModule>()
  return {
    ...actual,
    homedir: homedirMock.mockImplementation(actual.homedir)
  }
})

import {
  computeTraeHookTrustedHash,
  getTraeConfigTomlPath,
  getTraeHookTrustKey,
  getTraeManagedCommand,
  getTraeManagedScriptPath,
  getTraeMarketplaceDir,
  getTraePluginCacheRoot,
  TRAE_HOOK_EVENTS,
  TRAE_PLUGIN_VERSION
} from './hook-settings'
import { TraeHookService } from './hook-service'

const EXISTING_USER_TOML = [
  'model = "DeepSeek-V4.1-Flash"',
  'model_provider = "trae"',
  'instructions = """first paragraph',
  '',
  '',
  'second paragraph"""',
  '',
  '[projects."/Users/dev/project-a"]',
  'trust_level = "trusted"',
  '',
  '[plugins."lark@trae-cloud"]',
  'enabled = true',
  '',
  '[marketplaces.local]',
  'source_type = "local"',
  'source = "/Users/dev/.trae/.tmp/marketplaces/local"',
  '',
  '[hooks.state."user-plugin@local:hooks/hooks.json:stop:0:0"]',
  'trusted_hash = "sha256:userhash"',
  ''
].join('\n')

describe('TraeHookService', () => {
  let homeDir = ''
  let previousTraeHome: string | undefined
  let service: TraeHookService

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'orca-trae-hook-service-'))
    previousTraeHome = process.env.TRAE_HOME
    delete process.env.TRAE_HOME
    homedirMock.mockReturnValue(homeDir)
    service = new TraeHookService()
  })

  afterEach(() => {
    if (previousTraeHome === undefined) {
      delete process.env.TRAE_HOME
    } else {
      process.env.TRAE_HOME = previousTraeHome
    }
    rmSync(homeDir, { recursive: true, force: true })
  })

  it('reports not_installed on an empty home without creating files', () => {
    const status = service.getStatus()
    expect(status).toEqual({
      agent: 'trae',
      state: 'not_installed',
      configPath: getTraeConfigTomlPath(),
      managedHooksPresent: false,
      detail: null
    })
    expect(existsSync(join(homeDir, '.trae'))).toBe(false)
  })

  it('installs plugin files, launcher script, and traecli.toml entries idempotently while preserving user config', () => {
    const configPath = getTraeConfigTomlPath()
    mkdirSync(join(homeDir, '.trae'), { recursive: true })
    writeFileSync(configPath, EXISTING_USER_TOML, 'utf-8')

    const first = service.install()
    expect(first).toEqual({
      agent: 'trae',
      state: 'installed',
      configPath,
      managedHooksPresent: true,
      detail: null
    })

    const scriptPath = getTraeManagedScriptPath()
    expect(existsSync(scriptPath)).toBe(true)
    const scriptContent = readFileSync(scriptPath, 'utf-8')
    expect(scriptContent).toContain('/hook/trae')
    expect(scriptContent).toContain('ORCA_AGENT_HOOK_ENDPOINT')
    expect(scriptContent).toContain('ORCA_PANE_KEY')

    const cacheHooksPath = join(
      getTraePluginCacheRoot(),
      TRAE_PLUGIN_VERSION,
      'hooks',
      'hooks.json'
    )
    const parsedHooks = JSON.parse(readFileSync(cacheHooksPath, 'utf-8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }>>
    }
    const expectedCommand = getTraeManagedCommand(scriptPath)
    for (const event of TRAE_HOOK_EVENTS) {
      expect(parsedHooks.hooks[event.eventName]).toEqual([
        {
          hooks: [
            {
              type: 'command',
              command: expectedCommand,
              timeout: 10
            }
          ]
        }
      ])
    }

    const tomlAfterFirst = readFileSync(configPath, 'utf-8')
    expect(tomlAfterFirst).toContain('model = "DeepSeek-V4.1-Flash"')
    expect(tomlAfterFirst).toContain('[projects."/Users/dev/project-a"]')
    expect(tomlAfterFirst).toContain('[plugins."lark@trae-cloud"]')
    expect(tomlAfterFirst).toContain('[marketplaces.local]')
    expect(tomlAfterFirst).toContain('[hooks.state."user-plugin@local:hooks/hooks.json:stop:0:0"]')
    expect(tomlAfterFirst).toContain('[marketplaces.orca]')
    expect(tomlAfterFirst).toContain('[plugins."orca-status@orca"]')
    for (const event of TRAE_HOOK_EVENTS) {
      const trustKey = getTraeHookTrustKey(event.eventLabel)
      const expectedHash = computeTraeHookTrustedHash(event.eventLabel, expectedCommand)
      expect(tomlAfterFirst).toContain(`[hooks.state."${trustKey}"]`)
      expect(tomlAfterFirst).toContain(`trusted_hash = "${expectedHash}"`)
    }

    // Re-install is idempotent (no duplicate tables, byte-identical traecli.toml).
    const second = service.install()
    expect(second.state).toBe('installed')
    expect(readFileSync(configPath, 'utf-8')).toBe(tomlAfterFirst)
  })

  it('reports partial when a trust hash is stale or a plugin file is removed', () => {
    service.install()
    const configPath = getTraeConfigTomlPath()
    const originalToml = readFileSync(configPath, 'utf-8')

    // Corrupt one trust hash
    writeFileSync(
      configPath,
      originalToml.replace(/trusted_hash = "sha256:[^"]+"/, 'trusted_hash = "sha256:stale"'),
      'utf-8'
    )
    const staleStatus = service.getStatus()
    expect(staleStatus.state).toBe('partial')
    expect(staleStatus.managedHooksPresent).toBe(true)
    expect(staleStatus.detail).toContain('trust hash missing or stale')

    // Re-installing repairs it back to installed
    expect(service.install().state).toBe('installed')
  })

  it('removes only Orca-managed plugin files and traecli.toml entries while preserving user config', () => {
    const configPath = getTraeConfigTomlPath()
    mkdirSync(join(homeDir, '.trae'), { recursive: true })
    writeFileSync(configPath, EXISTING_USER_TOML, 'utf-8')

    service.install()
    const removed = service.remove()
    expect(removed).toEqual({
      agent: 'trae',
      state: 'not_installed',
      configPath,
      managedHooksPresent: false,
      detail: null
    })

    expect(existsSync(getTraeMarketplaceDir())).toBe(false)
    expect(existsSync(getTraePluginCacheRoot())).toBe(false)

    const remainingToml = readFileSync(configPath, 'utf-8')
    expect(remainingToml).toBe(EXISTING_USER_TOML)

    // Removing again is an idempotent no-op.
    expect(service.remove().state).toBe('not_installed')
    expect(readFileSync(configPath, 'utf-8')).toBe(EXISTING_USER_TOML)
  })

  it('refreshes an existing managed script without creating missing files', async () => {
    const scriptPath = getTraeManagedScriptPath()
    await service.refreshManagedScripts()
    expect(existsSync(scriptPath)).toBe(false)

    mkdirSync(join(homeDir, '.orca', 'agent-hooks'), { recursive: true })
    writeFileSync(scriptPath, '#!/bin/sh\necho stale\n', 'utf-8')

    await service.refreshManagedScripts()
    expect(readFileSync(scriptPath, 'utf-8')).toContain('/hook/trae')
    expect(existsSync(join(homeDir, '.trae'))).toBe(false)
  })
})
