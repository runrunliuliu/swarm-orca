import { readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

const MAX_TEXT_CHARS = 500

// The decision center is configured entirely by trusted environment: the main
// process owns the script path and state dirs, so a renderer can never point
// the app at an arbitrary script or ledger.
const SCRIPT_ENV = 'ORCA_AUTO_EVOLVE_CENTER'
const STATE_DIRS_ENV = 'ORCA_AUTO_EVOLVE_STATE_DIRS'
const TICK_LOG_ENV = 'ORCA_AUTO_EVOLVE_TICK_LOG'
const LAUNCH_FILE_ENV = 'ORCA_AUTO_EVOLVE_LAUNCH_FILE'
export const AUTO_EVOLVE_CENTER_CONFIG_FILENAME = 'auto-evolve-center.json'
export const AUTO_EVOLVE_HOST_CONFIG_FILENAME = 'auto-evolve-host.json'

export type AutoEvolveCenterConfig = {
  scriptPath: string
  stateDirs: string[]
  /** Optional host-configured tick log path for read-only tailing (#365). */
  tickLogPath?: string
  /** Optional host-configured launch file; only allowedAgents/startupAgent
   *  are read back for the health rail (#414). */
  launchFile?: string
}

function isNonEmptyString(value: unknown, max = MAX_TEXT_CHARS): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

const AutoEvolveCenterFileConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    scriptPath: z.string().min(1).max(4096),
    stateDirs: z.array(z.string().min(1).max(4096)).min(1),
    tickLogPath: z.string().min(1).max(4096).optional(),
    launchFile: z.string().min(1).max(4096).optional()
  })
  .strict()

function getErrnoCode(error: unknown): string | null {
  return typeof error === 'object' && error !== null && 'code' in error
    ? typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : null
    : null
}

function readAutoEvolveCenterConfigFile(userDataDir: string): AutoEvolveCenterConfig | null {
  const configPath = path.join(userDataDir, AUTO_EVOLVE_CENTER_CONFIG_FILENAME)
  let rawText: string
  try {
    rawText = readFileSync(configPath, 'utf8')
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      return null
    }
    throw new Error(
      `auto_evolve_center misconfigured: failed to read ${AUTO_EVOLVE_CENTER_CONFIG_FILENAME}`
    )
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawText)
  } catch {
    throw new Error(
      `auto_evolve_center misconfigured: ${AUTO_EVOLVE_CENTER_CONFIG_FILENAME} is not valid JSON`
    )
  }
  const parsed = AutoEvolveCenterFileConfigSchema.safeParse(parsedJson)
  if (!parsed.success) {
    throw new Error(
      `auto_evolve_center misconfigured: ${AUTO_EVOLVE_CENTER_CONFIG_FILENAME} requires ` +
        'schemaVersion 1, absolute scriptPath, and non-empty absolute stateDirs'
    )
  }
  const scriptPath = parsed.data.scriptPath.trim()
  const stateDirs = parsed.data.stateDirs.map((dir) => dir.trim())
  const tickLogPath = parsed.data.tickLogPath?.trim()
  const launchFile = parsed.data.launchFile?.trim()
  if (
    !isNonEmptyString(scriptPath, 4096) ||
    !path.isAbsolute(scriptPath) ||
    stateDirs.some((dir) => !isNonEmptyString(dir, 4096) || !path.isAbsolute(dir)) ||
    (tickLogPath !== undefined &&
      (!isNonEmptyString(tickLogPath, 4096) || !path.isAbsolute(tickLogPath))) ||
    (launchFile !== undefined &&
      (!isNonEmptyString(launchFile, 4096) || !path.isAbsolute(launchFile)))
  ) {
    throw new Error(
      `auto_evolve_center misconfigured: ${AUTO_EVOLVE_CENTER_CONFIG_FILENAME} requires ` +
        'absolute scriptPath, absolute stateDirs, and optional absolute tickLogPath'
    )
  }
  return {
    scriptPath,
    stateDirs: [...new Set(stateDirs)],
    ...(tickLogPath ? { tickLogPath } : {}),
    ...(launchFile ? { launchFile } : {})
  }
}

/** Returns null when the feature is not configured; throws on a malformed one. */
export function resolveAutoEvolveCenterConfig(
  env: NodeJS.ProcessEnv = process.env,
  userDataDir?: string
): AutoEvolveCenterConfig | null {
  const scriptPath = env[SCRIPT_ENV]
  const stateDirsRaw = env[STATE_DIRS_ENV]
  const tickLogEnv = env[TICK_LOG_ENV]?.trim()
  const launchFileEnv = env[LAUNCH_FILE_ENV]?.trim()
  if (tickLogEnv && (!isNonEmptyString(tickLogEnv, 4096) || !path.isAbsolute(tickLogEnv))) {
    throw new Error(
      `auto_evolve_center misconfigured: ${TICK_LOG_ENV} must be an absolute file path`
    )
  }
  if (
    launchFileEnv &&
    (!isNonEmptyString(launchFileEnv, 4096) || !path.isAbsolute(launchFileEnv))
  ) {
    throw new Error(
      `auto_evolve_center misconfigured: ${LAUNCH_FILE_ENV} must be an absolute file path`
    )
  }
  if (!scriptPath && !stateDirsRaw) {
    const fileConfig = userDataDir ? readAutoEvolveCenterConfigFile(userDataDir) : null
    if (!fileConfig) {
      return null
    }
    return {
      ...fileConfig,
      ...(tickLogEnv ? { tickLogPath: tickLogEnv } : {}),
      ...(launchFileEnv ? { launchFile: launchFileEnv } : {})
    }
  }
  const stateDirs = (stateDirsRaw ?? '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0)
  if (
    !isNonEmptyString(scriptPath, 4096) ||
    !path.isAbsolute(scriptPath) ||
    stateDirs.length === 0 ||
    stateDirs.some((dir) => !path.isAbsolute(dir))
  ) {
    throw new Error(
      `auto_evolve_center misconfigured: ${SCRIPT_ENV} must be an absolute script path and ` +
        `${STATE_DIRS_ENV} absolute ${path.delimiter}-separated state directories`
    )
  }
  return {
    scriptPath,
    stateDirs: [...new Set(stateDirs)],
    ...(tickLogEnv ? { tickLogPath: tickLogEnv } : {}),
    ...(launchFileEnv ? { launchFile: launchFileEnv } : {})
  }
}
