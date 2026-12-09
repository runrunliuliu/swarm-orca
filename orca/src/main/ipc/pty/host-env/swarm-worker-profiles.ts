import { existsSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const SWARM_WORKER_PROFILES_ENV_KEY = 'SWARM_WORKER_PROFILES'
const REPO_RELATIVE_PROFILES_PATH = join('swarm', 'worker-model-profiles.json')

/**
 * Default `SWARM_WORKER_PROFILES` to `<cwd>/swarm/worker-model-profiles.json` when
 * no override is set and that file exists directly under `cwd`.
 *
 * Explicit settings (including an empty string, which `swarm` rejects fail-closed)
 * are preserved untouched, and we never walk above `cwd`.
 */
export function applyDefaultSwarmWorkerProfilesEnv(
  baseEnv: Record<string, string>,
  cwd?: string
): void {
  if (
    baseEnv[SWARM_WORKER_PROFILES_ENV_KEY] !== undefined ||
    process.env[SWARM_WORKER_PROFILES_ENV_KEY] !== undefined
  ) {
    return
  }
  const trimmed = cwd?.trim()
  if (!trimmed) {
    return
  }
  const candidate = join(trimmed, REPO_RELATIVE_PROFILES_PATH)
  try {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      return
    }
    baseEnv[SWARM_WORKER_PROFILES_ENV_KEY] = realpathSync(candidate)
  } catch {
    // Best-effort default: an unreadable or disappearing path leaves the env unset.
  }
}
