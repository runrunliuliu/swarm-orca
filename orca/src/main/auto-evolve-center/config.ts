import { readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

const MAX_TEXT_CHARS = 500

// The decision center is configured entirely by trusted environment: the main
// process owns the script path and state dirs, so a renderer can never point
// the app at an arbitrary script or ledger.
const SCRIPT_ENV = 'ORCA_AUTO_EVOLVE_CENTER'
const STATE_DIRS_ENV = 'ORCA_AUTO_EVOLVE_STATE_DIRS'
export const AUTO_EVOLVE_CENTER_CONFIG_FILENAME = 'auto-evolve-center.json'

export type AutoEvolveCenterConfig = {
  scriptPath: string
  stateDirs: string[]
}

function isNonEmptyString(value: unknown, max = MAX_TEXT_CHARS): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

const AutoEvolveCenterFileConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    scriptPath: z.string().min(1).max(4096),
    stateDirs: z.array(z.string().min(1).max(4096)).min(1)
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
  if (
    !isNonEmptyString(scriptPath, 4096) ||
    !path.isAbsolute(scriptPath) ||
    stateDirs.some((dir) => !isNonEmptyString(dir, 4096) || !path.isAbsolute(dir))
  ) {
    throw new Error(
      `auto_evolve_center misconfigured: ${AUTO_EVOLVE_CENTER_CONFIG_FILENAME} requires ` +
        'absolute scriptPath and absolute stateDirs'
    )
  }
  return { scriptPath, stateDirs: [...new Set(stateDirs)] }
}

/** Returns null when the feature is not configured; throws on a malformed one. */
export function resolveAutoEvolveCenterConfig(
  env: NodeJS.ProcessEnv = process.env,
  userDataDir?: string
): AutoEvolveCenterConfig | null {
  const scriptPath = env[SCRIPT_ENV]
  const stateDirsRaw = env[STATE_DIRS_ENV]
  if (!scriptPath && !stateDirsRaw) {
    return userDataDir ? readAutoEvolveCenterConfigFile(userDataDir) : null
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
  return { scriptPath, stateDirs: [...new Set(stateDirs)] }
}

