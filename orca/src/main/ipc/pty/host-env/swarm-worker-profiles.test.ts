import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SWARM_WORKER_PROFILES_ENV_KEY,
  applyDefaultSwarmWorkerProfilesEnv
} from './swarm-worker-profiles'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-swarm-worker-profiles-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('applyDefaultSwarmWorkerProfilesEnv', () => {
  it('defaults SWARM_WORKER_PROFILES to <cwd>/swarm/worker-model-profiles.json when present', () => {
    vi.stubEnv(SWARM_WORKER_PROFILES_ENV_KEY, undefined)
    const root = makeTempDir()
    const swarmDir = join(root, 'swarm')
    mkdirSync(swarmDir, { recursive: true })
    const profiles = join(swarmDir, 'worker-model-profiles.json')
    writeFileSync(profiles, '{}\n')

    const env: Record<string, string> = {}
    applyDefaultSwarmWorkerProfilesEnv(env, root)

    expect(env[SWARM_WORKER_PROFILES_ENV_KEY]).toBe(realpathSync(profiles))
  })

  it('canonicalizes symlinked cwd paths so swarm profile pin checks accept the path', () => {
    vi.stubEnv(SWARM_WORKER_PROFILES_ENV_KEY, undefined)
    const parent = makeTempDir()
    const realRoot = join(parent, 'real-repo')
    const linkedRoot = join(parent, 'linked-repo')
    mkdirSync(join(realRoot, 'swarm'), { recursive: true })
    const profiles = join(realRoot, 'swarm', 'worker-model-profiles.json')
    writeFileSync(profiles, '{}\n')
    symlinkSync(realRoot, linkedRoot, 'dir')

    const env: Record<string, string> = {}
    applyDefaultSwarmWorkerProfilesEnv(env, linkedRoot)

    expect(env[SWARM_WORKER_PROFILES_ENV_KEY]).toBe(realpathSync(profiles))
  })

  it('never overwrites an explicit baseEnv or process.env value, including empty string', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'swarm'), { recursive: true })
    writeFileSync(join(root, 'swarm', 'worker-model-profiles.json'), '{}\n')

    vi.stubEnv(SWARM_WORKER_PROFILES_ENV_KEY, undefined)
    const explicitEmpty: Record<string, string> = { [SWARM_WORKER_PROFILES_ENV_KEY]: '' }
    applyDefaultSwarmWorkerProfilesEnv(explicitEmpty, root)
    expect(explicitEmpty[SWARM_WORKER_PROFILES_ENV_KEY]).toBe('')

    const explicitCustom: Record<string, string> = {
      [SWARM_WORKER_PROFILES_ENV_KEY]: '/private/profiles.json'
    }
    applyDefaultSwarmWorkerProfilesEnv(explicitCustom, root)
    expect(explicitCustom[SWARM_WORKER_PROFILES_ENV_KEY]).toBe('/private/profiles.json')

    vi.stubEnv(SWARM_WORKER_PROFILES_ENV_KEY, '/host/private/profiles.json')
    const inheritedEnv: Record<string, string> = {}
    applyDefaultSwarmWorkerProfilesEnv(inheritedEnv, root)
    expect(inheritedEnv[SWARM_WORKER_PROFILES_ENV_KEY]).toBeUndefined()
  })

  it('leaves env unset when cwd has no swarm/worker-model-profiles.json and never walks up', () => {
    vi.stubEnv(SWARM_WORKER_PROFILES_ENV_KEY, undefined)
    const parent = makeTempDir()
    mkdirSync(join(parent, 'swarm'), { recursive: true })
    writeFileSync(join(parent, 'swarm', 'worker-model-profiles.json'), '{}\n')
    const nested = join(parent, 'other-repo')
    mkdirSync(nested, { recursive: true })

    const env: Record<string, string> = {}
    applyDefaultSwarmWorkerProfilesEnv(env, nested)

    expect(env[SWARM_WORKER_PROFILES_ENV_KEY]).toBeUndefined()
  })
})
