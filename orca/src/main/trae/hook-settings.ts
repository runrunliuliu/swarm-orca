import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, posix as pathPosix } from 'node:path'
import {
  buildManagedCommandHook,
  getSharedManagedScriptPath,
  MANAGED_HOOK_TIMEOUT_SECONDS,
  wrapPosixHookCommand,
  wrapWindowsHookCommand,
  type HookDefinition
} from '../agent-hooks/installer-utils'

const TRAE_SCRIPT_BASE = 'trae-hook'

export const TRAE_MARKETPLACE_NAME = 'orca'
export const TRAE_PLUGIN_NAME = 'orca-status'
export const TRAE_PLUGIN_ID = `${TRAE_PLUGIN_NAME}@${TRAE_MARKETPLACE_NAME}`
export const TRAE_PLUGIN_VERSION = '1.0.0'
export const TRAE_PLUGIN_HOOKS_REL_PATH = 'hooks/hooks.json'

export type TraeHookEventSpec = {
  readonly eventName:
    | 'SessionStart'
    | 'UserPromptSubmit'
    | 'PreToolUse'
    | 'PostToolUse'
    | 'Stop'
    | 'SessionEnd'
  readonly eventLabel:
    | 'session_start'
    | 'user_prompt_submit'
    | 'pre_tool_use'
    | 'post_tool_use'
    | 'stop'
    | 'session_end'
}

export const TRAE_HOOK_EVENTS: readonly TraeHookEventSpec[] = [
  { eventName: 'SessionStart', eventLabel: 'session_start' },
  { eventName: 'UserPromptSubmit', eventLabel: 'user_prompt_submit' },
  { eventName: 'PreToolUse', eventLabel: 'pre_tool_use' },
  { eventName: 'PostToolUse', eventLabel: 'post_tool_use' },
  { eventName: 'Stop', eventLabel: 'stop' },
  { eventName: 'SessionEnd', eventLabel: 'session_end' }
] as const

export function getTraeHome(): string {
  return process.env.TRAE_HOME?.trim() || join(homedir(), '.trae')
}

export function getTraeConfigTomlPath(traeHome: string = getTraeHome()): string {
  return join(traeHome, 'traecli.toml')
}

export function getTraeRemoteConfigTomlPath(remoteHome: string): string {
  return pathPosix.join(remoteHome.replace(/\/+$/, ''), '.trae', 'traecli.toml')
}

export function getTraeMarketplaceDir(traeHome: string = getTraeHome()): string {
  return join(traeHome, 'plugins', 'orca-marketplace')
}

export function getTraeRemoteMarketplaceDir(remoteHome: string): string {
  return pathPosix.join(remoteHome.replace(/\/+$/, ''), '.trae', 'plugins', 'orca-marketplace')
}

export function getTraePluginCacheRoot(traeHome: string = getTraeHome()): string {
  return join(traeHome, 'plugins', 'cache', TRAE_MARKETPLACE_NAME, TRAE_PLUGIN_NAME)
}

export function getTraeRemotePluginCacheRoot(remoteHome: string): string {
  return pathPosix.join(
    remoteHome.replace(/\/+$/, ''),
    '.trae',
    'plugins',
    'cache',
    TRAE_MARKETPLACE_NAME,
    TRAE_PLUGIN_NAME
  )
}

export function getTraeManagedScriptFileName(): string {
  return process.platform === 'win32' ? `${TRAE_SCRIPT_BASE}.cmd` : `${TRAE_SCRIPT_BASE}.sh`
}

export function getTraePosixManagedScriptFileName(): string {
  return `${TRAE_SCRIPT_BASE}.sh`
}

export function getTraeManagedScriptPath(): string {
  return getSharedManagedScriptPath(getTraeManagedScriptFileName())
}

export function getTraeManagedCommand(scriptPath: string): string {
  return process.platform === 'win32'
    ? wrapWindowsHookCommand(scriptPath)
    : wrapPosixHookCommand(scriptPath)
}

export function getTraeRemoteManagedCommand(scriptPath: string): string {
  return wrapPosixHookCommand(scriptPath)
}

export function getTraeHookTrustKey(eventLabel: TraeHookEventSpec['eventLabel']): string {
  return `${TRAE_PLUGIN_ID}:${TRAE_PLUGIN_HOOKS_REL_PATH}:${eventLabel}:0:0`
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize)
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key])
    }
    return sorted
  }
  return value
}

/**
 * Computes Trae CLI's `hooks.state.<key>.trusted_hash` for a single managed
 * command handler. Matches Trae CLI's canonical-JSON SHA256 digest.
 */
export function computeTraeHookTrustedHash(
  eventLabel: TraeHookEventSpec['eventLabel'],
  command: string,
  timeoutSec: number = MANAGED_HOOK_TIMEOUT_SECONDS
): string {
  const identity = {
    event_name: eventLabel,
    hooks: [
      {
        type: 'command',
        command,
        timeout: Math.max(1, timeoutSec),
        async: false
      }
    ]
  }
  const serialized = JSON.stringify(canonicalize(identity))
  return `sha256:${createHash('sha256').update(serialized).digest('hex')}`
}

export function buildTraeMarketplaceManifestJson(): string {
  return `${JSON.stringify(
    {
      name: TRAE_MARKETPLACE_NAME,
      plugins: [
        {
          name: TRAE_PLUGIN_NAME,
          source: {
            source: 'local',
            path: `./plugins/${TRAE_PLUGIN_NAME}`
          }
        }
      ]
    },
    null,
    2
  )}\n`
}

export function buildTraePluginManifestJson(): string {
  return `${JSON.stringify(
    {
      name: TRAE_PLUGIN_NAME,
      version: TRAE_PLUGIN_VERSION,
      description: 'Orca managed agent status hooks',
      hooks: `./${TRAE_PLUGIN_HOOKS_REL_PATH}`
    },
    null,
    2
  )}\n`
}

export function buildTraePluginHooksJson(command: string): string {
  const hooks: Record<string, HookDefinition[]> = {}
  for (const event of TRAE_HOOK_EVENTS) {
    hooks[event.eventName] = [{ hooks: [buildManagedCommandHook(command)] }]
  }
  return `${JSON.stringify({ hooks }, null, 2)}\n`
}
