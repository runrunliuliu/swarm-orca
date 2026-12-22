import path from 'node:path'
import { isValidAppVersion } from '../../shared/app-version'
import { runProcess } from '../../shared/child-process/run-process'

/**
 * Trae CLI releases verified against Orca's Trae hook & TUI integration.
 * 0.219.0 was observed to skip hook emission silently and 0.225.0 was
 * verified live (SessionStart/UserPromptSubmit schema unchanged), so
 * versions outside this set must warn rather than fail invisibly.
 */
export const SUPPORTED_TRAE_HOOK_CLI_VERSIONS = [
  '0.209.1',
  '0.210.1',
  '0.211.1',
  '0.212.1',
  '0.213.1',
  '0.214.1',
  '0.225.0'
] as const

const SUPPORTED_VERSION_SET: ReadonlySet<string> = new Set(SUPPORTED_TRAE_HOOK_CLI_VERSIONS)

const TRAE_BANNER_VERSION_PATTERN = /\bTRAE CLI\s*\(v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\)/

export type TraeCliVersionSupport =
  | { supported: true; version: string }
  | { supported: false; version: string; warning: string }
  | { supported: null; version: null }

export function parseTraeCliVersion(output: string | null | undefined): string | null {
  const version = output?.match(
    /(?:^|[^0-9A-Za-z])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/
  )?.[1]
  return version && isValidAppVersion(version) ? version : null
}

/** Extract the Trae CLI version printed in its startup banner (`TRAE CLI (vX.Y.Z)`). */
export function extractTraeBannerVersion(text: string): string | null {
  const match = TRAE_BANNER_VERSION_PATTERN.exec(text)
  return match ? parseTraeCliVersion(match[1]) : null
}

export function isSupportedTraeHookCliVersion(version: string | null | undefined): boolean {
  const parsed = parseTraeCliVersion(version)
  return parsed !== null && SUPPORTED_VERSION_SET.has(parsed)
}

export function formatUnsupportedTraeCliVersionWarning(version: string): string {
  return `Trae CLI ${version} is outside the supported hook window (${SUPPORTED_TRAE_HOOK_CLI_VERSIONS.join(', ')}); agent status hooks may not fire.`
}

export function evaluateTraeCliVersionSupport(
  version: string | null | undefined
): TraeCliVersionSupport {
  const parsed = parseTraeCliVersion(version)
  if (!parsed) {
    return { supported: null, version: null }
  }
  if (SUPPORTED_VERSION_SET.has(parsed)) {
    return { supported: true, version: parsed }
  }
  return {
    supported: false,
    version: parsed,
    warning: formatUnsupportedTraeCliVersionWarning(parsed)
  }
}

export function resolveTraeExecutableFromCommand(commandOverride?: string): string {
  const trimmed = commandOverride?.trim()
  if (!trimmed) {
    return 'traecli'
  }
  const firstToken = trimmed.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/)
  return firstToken?.[1] ?? firstToken?.[2] ?? firstToken?.[3] ?? 'traecli'
}

export async function probeTraeCliVersion(executablePath: string): Promise<string | null> {
  try {
    const pathKey = process.platform === 'win32' && process.env.Path !== undefined ? 'Path' : 'PATH'
    const executableDir = path.dirname(executablePath)
    const inheritedPath = process.env[pathKey]
    const includeExecutableDir = executableDir !== '.' && executableDir !== executablePath
    const result = await runProcess({
      program: executablePath,
      args: ['--version'],
      ...(includeExecutableDir
        ? {
            env: {
              ...process.env,
              [pathKey]: inheritedPath
                ? `${executableDir}${path.delimiter}${inheritedPath}`
                : executableDir
            }
          }
        : {}),
      timeoutMs: 3_000,
      maxOutputBytes: 4_096
    })
    return result.code === 0 ? parseTraeCliVersion(`${result.stdout}\n${result.stderr}`) : null
  } catch {
    return null
  }
}
