import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, posix as pathPosix } from 'node:path'
import type { SFTPWrapper } from 'ssh2'

import type { AgentHookInstallState, AgentHookInstallStatus } from '../../shared/agent-hook-types'
import { isDefinitiveAbsence } from '../../shared/definitive-filesystem-absence'
import { checkoutContextLines } from '../agent-hooks/checkout-context'
import { buildPosixAgentHookPostCommand } from '../agent-hooks/hook-post-command'
import {
  buildPosixHookPayloadCapture,
  buildPosixHookSpoolLines,
  buildWindowsHookEnvironmentGuardLines,
  buildWindowsHookStdinDrainEpilogue
} from '../agent-hooks/hook-stdin-contract'
import {
  buildWindowsAgentHookCurlPostCommand,
  createManagedCommandMatcher,
  writeManagedScript
} from '../agent-hooks/installer-utils'
import {
  readTextFileRemote,
  writeManagedScriptRemote,
  writeTextFileRemoteAtomic
} from '../agent-hooks/installer-utils-remote'
import { refreshManagedScriptIfPresent } from '../agent-hooks/managed-hook-script-refresh'
import { readManagedHookEventsFromJson } from '../agent-hooks/managed-hooks-json-events'
import { writeTomlConfigAtomically } from '../codex/config-toml-atomic-write'
import {
  buildTraeMarketplaceManifestJson,
  buildTraePluginHooksJson,
  buildTraePluginManifestJson,
  getTraeConfigTomlPath,
  getTraeHome,
  getTraeManagedCommand,
  getTraeManagedScriptFileName,
  getTraeManagedScriptPath,
  getTraeMarketplaceDir,
  getTraePluginCacheRoot,
  getTraePosixManagedScriptFileName,
  getTraeRemoteConfigTomlPath,
  getTraeRemoteManagedCommand,
  getTraeRemoteMarketplaceDir,
  getTraeRemotePluginCacheRoot,
  TRAE_HOOK_EVENTS,
  TRAE_PLUGIN_NAME,
  TRAE_PLUGIN_VERSION
} from './hook-settings'
import {
  readTraeManagedTomlState,
  removeTraeManagedTomlConfig,
  upsertTraeManagedTomlConfig
} from './trae-config-toml'

function getManagedScript(target: 'local' | 'posix' = 'local'): string {
  if (target === 'local' && process.platform === 'win32') {
    return [
      '@echo off',
      'setlocal',
      // Why: endpoint file holds the live port/token; a PTY that outlives an Orca restart carries stale env, so `call` it to refresh (else PTY env).
      'if defined ORCA_AGENT_HOOK_ENDPOINT if exist "%ORCA_AGENT_HOOK_ENDPOINT%" call "%ORCA_AGENT_HOOK_ENDPOINT%" 2>nul',
      ...buildWindowsHookEnvironmentGuardLines(),
      buildWindowsAgentHookCurlPostCommand('trae'),
      'exit /b 0',
      ...buildWindowsHookStdinDrainEpilogue(),
      ''
    ].join('\r\n')
  }

  return [
    '#!/bin/sh',
    ...buildPosixHookPayloadCapture(),
    ...checkoutContextLines(),
    ...buildPosixHookSpoolLines('trae'),
    // Why: endpoint file holds the live port/token; PTYs that outlive an Orca restart carry stale env, so source it to reach the new server (else PTY env).
    'if [ -n "$ORCA_AGENT_HOOK_ENDPOINT" ] && [ -r "$ORCA_AGENT_HOOK_ENDPOINT" ]; then',
    '  . "$ORCA_AGENT_HOOK_ENDPOINT" 2>/dev/null || :',
    'fi',
    'if [ -z "$ORCA_AGENT_HOOK_PORT" ] || [ -z "$ORCA_AGENT_HOOK_TOKEN" ] || [ -z "$ORCA_PANE_KEY" ]; then',
    '  spool_hook_event',
    '  exit 0',
    'fi',
    ...buildPosixAgentHookPostCommand('trae').map((line, index, lines) =>
      index === lines.length - 1 ? `${line} >/dev/null 2>&1 || spool_hook_event` : line
    ),
    'exit 0',
    ''
  ].join('\n')
}

function writeTextFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  if (existsSync(filePath)) {
    try {
      if (readFileSync(filePath, 'utf-8') === content) {
        return
      }
    } catch {
      // Fall through to atomic rewrite.
    }
  }
  const tmpPath = join(dir, `.${Date.now()}-${randomUUID()}.tmp`)
  try {
    writeFileSync(tmpPath, content, 'utf-8')
    renameSync(tmpPath, filePath)
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // best effort
      }
    }
  }
}

/** '' when the file is definitively absent; null when it exists but cannot be read. */
function readTextOrAbsent(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf-8')
  } catch (error) {
    return isDefinitiveAbsence(error) ? '' : null
  }
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function status(
  configPath: string,
  state: AgentHookInstallState,
  detail: string | null,
  managedHooksPresent = false
): AgentHookInstallStatus {
  return { agent: 'trae', state, configPath, managedHooksPresent, detail }
}

function writeLocalPluginFiles(
  marketplaceDir: string,
  cacheRoot: string,
  command: string
): void {
  const marketplaceManifest = buildTraeMarketplaceManifestJson()
  const pluginManifest = buildTraePluginManifestJson()
  const hooksJson = buildTraePluginHooksJson(command)

  // Local marketplace source tree (referenced by `[marketplaces.orca]`).
  writeTextFileAtomic(
    join(marketplaceDir, '.agents', 'plugins', 'marketplace.json'),
    marketplaceManifest
  )
  const marketplacePluginDir = join(marketplaceDir, 'plugins', TRAE_PLUGIN_NAME)
  writeTextFileAtomic(
    join(marketplacePluginDir, '.codex-plugin', 'plugin.json'),
    pluginManifest
  )
  writeTextFileAtomic(join(marketplacePluginDir, 'hooks', 'hooks.json'), hooksJson)

  // Active plugin cache tree (loaded by Trae CLI at runtime).
  writeTextFileAtomic(join(cacheRoot, '.active-version'), `${TRAE_PLUGIN_VERSION}\n`)
  const cacheVersionDir = join(cacheRoot, TRAE_PLUGIN_VERSION)
  writeTextFileAtomic(join(cacheVersionDir, '.codex-plugin', 'plugin.json'), pluginManifest)
  writeTextFileAtomic(join(cacheVersionDir, 'hooks', 'hooks.json'), hooksJson)
}

function removeIfEmpty(dirPath: string): void {
  try {
    if (existsSync(dirPath) && readdirSync(dirPath).length === 0) {
      rmSync(dirPath, { recursive: true, force: true })
    }
  } catch {
    // best effort
  }
}

export class TraeHookService {
  async refreshManagedScripts(): Promise<void> {
    await refreshManagedScriptIfPresent(getTraeManagedScriptPath(), getManagedScript())
  }

  getStatus(): AgentHookInstallStatus {
    const traeHome = getTraeHome()
    const configPath = getTraeConfigTomlPath(traeHome)
    const tomlText = readTextOrAbsent(configPath)
    if (tomlText === null) {
      return status(configPath, 'error', 'Could not read Trae traecli.toml')
    }

    const scriptPath = getTraeManagedScriptPath()
    const command = getTraeManagedCommand(scriptPath)
    const marketplaceDir = getTraeMarketplaceDir(traeHome)
    const cacheRoot = getTraePluginCacheRoot(traeHome)

    const tomlState = readTraeManagedTomlState(tomlText, marketplaceDir, command)
    const cacheHooksPath = join(cacheRoot, TRAE_PLUGIN_VERSION, 'hooks', 'hooks.json')
    const cacheHooksText = readTextOrAbsent(cacheHooksPath)
    const cacheActiveVersion = readTextOrAbsent(join(cacheRoot, '.active-version'))?.trim()
    const marketplaceManifestPresent = existsSync(
      join(marketplaceDir, '.agents', 'plugins', 'marketplace.json')
    )

    const matcher = createManagedCommandMatcher(getTraeManagedScriptFileName())
    const presentEvents =
      cacheHooksText !== null
        ? readManagedHookEventsFromJson(
            parseJsonOrNull(cacheHooksText),
            TRAE_HOOK_EVENTS.map((event) => event.eventName),
            matcher
          )
        : new Set<string>()

    const anyFilesPresent =
      presentEvents.size > 0 ||
      existsSync(cacheRoot) ||
      existsSync(marketplaceDir)

    if (!tomlState.anyManagedEntryPresent && !anyFilesPresent) {
      return status(configPath, 'not_installed', null, false)
    }

    const missingReasons: string[] = []
    if (!tomlState.marketplaceValid) {
      missingReasons.push('marketplace registration missing or stale in traecli.toml')
    }
    if (!tomlState.pluginEnabled) {
      missingReasons.push('orca-status plugin is not enabled in traecli.toml')
    }
    if (!marketplaceManifestPresent) {
      missingReasons.push('local marketplace manifest is missing')
    }
    if (cacheActiveVersion !== TRAE_PLUGIN_VERSION) {
      missingReasons.push('active plugin version marker is missing or stale')
    }

    const missingHookEvents = TRAE_HOOK_EVENTS.filter((event) => !presentEvents.has(event.eventName))
    if (missingHookEvents.length > 0) {
      missingReasons.push(
        `managed hook missing for events: ${missingHookEvents.map((e) => e.eventName).join(', ')}`
      )
    }

    const missingTrustEvents = TRAE_HOOK_EVENTS.filter(
      (event) => !tomlState.trustedEventLabels.has(event.eventLabel)
    )
    if (missingTrustEvents.length > 0) {
      missingReasons.push(
        `trust hash missing or stale for events: ${missingTrustEvents.map((e) => e.eventLabel).join(', ')}`
      )
    }

    if (missingReasons.length === 0) {
      return status(configPath, 'installed', null, true)
    }
    return status(configPath, 'partial', missingReasons.join('; '), true)
  }

  install(): AgentHookInstallStatus {
    const traeHome = getTraeHome()
    const configPath = getTraeConfigTomlPath(traeHome)
    const tomlText = readTextOrAbsent(configPath)
    if (tomlText === null) {
      return status(configPath, 'error', 'Could not read Trae traecli.toml')
    }

    const scriptPath = getTraeManagedScriptPath()
    const command = getTraeManagedCommand(scriptPath)
    const marketplaceDir = getTraeMarketplaceDir(traeHome)
    const cacheRoot = getTraePluginCacheRoot(traeHome)

    // Write script and plugin files before updating traecli.toml so Trae CLI never
    // observes an enabled plugin pointing at missing files.
    writeManagedScript(scriptPath, getManagedScript())
    writeLocalPluginFiles(marketplaceDir, cacheRoot, command)

    const nextToml = upsertTraeManagedTomlConfig(tomlText, marketplaceDir, command)
    if (nextToml !== tomlText || !existsSync(configPath)) {
      writeTomlConfigAtomically(configPath, nextToml, { newFileMode: 0o600 })
    }
    return this.getStatus()
  }

  /** Install Trae CLI managed hooks on an SSH execution host (POSIX shell contract). */
  async installRemote(sftp: SFTPWrapper, remoteHome: string): Promise<AgentHookInstallStatus> {
    const remoteConfigPath = getTraeRemoteConfigTomlPath(remoteHome)
    const remoteScriptFileName = getTraePosixManagedScriptFileName()
    const remoteScriptPath = pathPosix.join(
      remoteHome.replace(/\/+$/, ''),
      '.orca',
      'agent-hooks',
      remoteScriptFileName
    )
    const remoteMarketplaceDir = getTraeRemoteMarketplaceDir(remoteHome)
    const remoteCacheRoot = getTraeRemotePluginCacheRoot(remoteHome)

    try {
      const existingToml = (await readTextFileRemote(sftp, remoteConfigPath)) ?? ''
      const command = getTraeRemoteManagedCommand(remoteScriptPath)
      const marketplaceManifest = buildTraeMarketplaceManifestJson()
      const pluginManifest = buildTraePluginManifestJson()
      const hooksJson = buildTraePluginHooksJson(command)

      await writeManagedScriptRemote(sftp, remoteScriptPath, getManagedScript('posix'))

      await writeTextFileRemoteAtomic(
        sftp,
        pathPosix.join(remoteMarketplaceDir, '.agents', 'plugins', 'marketplace.json'),
        marketplaceManifest
      )
      const remoteMarketplacePluginDir = pathPosix.join(
        remoteMarketplaceDir,
        'plugins',
        TRAE_PLUGIN_NAME
      )
      await writeTextFileRemoteAtomic(
        sftp,
        pathPosix.join(remoteMarketplacePluginDir, '.codex-plugin', 'plugin.json'),
        pluginManifest
      )
      await writeTextFileRemoteAtomic(
        sftp,
        pathPosix.join(remoteMarketplacePluginDir, 'hooks', 'hooks.json'),
        hooksJson
      )

      await writeTextFileRemoteAtomic(
        sftp,
        pathPosix.join(remoteCacheRoot, '.active-version'),
        `${TRAE_PLUGIN_VERSION}\n`
      )
      const remoteCacheVersionDir = pathPosix.join(remoteCacheRoot, TRAE_PLUGIN_VERSION)
      await writeTextFileRemoteAtomic(
        sftp,
        pathPosix.join(remoteCacheVersionDir, '.codex-plugin', 'plugin.json'),
        pluginManifest
      )
      await writeTextFileRemoteAtomic(
        sftp,
        pathPosix.join(remoteCacheVersionDir, 'hooks', 'hooks.json'),
        hooksJson
      )

      const nextToml = upsertTraeManagedTomlConfig(existingToml, remoteMarketplaceDir, command)
      await writeTextFileRemoteAtomic(sftp, remoteConfigPath, nextToml)

      return status(remoteConfigPath, 'installed', null, true)
    } catch (err) {
      return status(
        remoteConfigPath,
        'error',
        err instanceof Error ? err.message : String(err),
        false
      )
    }
  }

  remove(): AgentHookInstallStatus {
    const traeHome = getTraeHome()
    const configPath = getTraeConfigTomlPath(traeHome)
    const tomlText = readTextOrAbsent(configPath)
    if (tomlText === null) {
      return status(configPath, 'error', 'Could not read Trae traecli.toml')
    }

    if (existsSync(configPath)) {
      const { content: nextToml, changed } = removeTraeManagedTomlConfig(tomlText)
      if (changed) {
        writeTomlConfigAtomically(configPath, nextToml, { newFileMode: 0o600 })
      }
    }

    const marketplaceDir = getTraeMarketplaceDir(traeHome)
    const cacheRoot = getTraePluginCacheRoot(traeHome)
    rmSync(marketplaceDir, { recursive: true, force: true })
    rmSync(cacheRoot, { recursive: true, force: true })
    removeIfEmpty(dirname(cacheRoot))

    return this.getStatus()
  }
}

export const traeHookService = new TraeHookService()
