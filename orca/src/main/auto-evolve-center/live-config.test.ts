import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AUTO_EVOLVE_CENTER_CONFIG_FILENAME } from './service'
import {
  AUTO_EVOLVE_HOST_CONFIG_FILENAME,
  parseAutoEvolveLiveRequest,
  resolveLiveConfigScript,
  resolveLiveInvocation
} from './live-config'

const cleanup: string[] = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('live config resolution', () => {
  it('derives the sibling script and host config from the center file config', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-live-'))
    cleanup.push(dir)
    await writeFile(
      path.join(dir, AUTO_EVOLVE_CENTER_CONFIG_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        scriptPath: '/opt/swarm/auto_evolve_center.py',
        stateDirs: ['/state/a']
      })
    )
    expect(resolveLiveInvocation({}, dir)).toEqual({
      scriptPath: '/opt/swarm/auto_evolve_live_config.py',
      hostConfigPath: path.join(dir, AUTO_EVOLVE_HOST_CONFIG_FILENAME),
      stateDirs: ['/state/a']
    })
  })

  it('requires an absolute override script and returns null when unconfigured', async () => {
    expect(resolveLiveConfigScript({}, undefined)).toBeNull()
    expect(() => resolveLiveConfigScript({ ORCA_AUTO_EVOLVE_LIVE_CONFIG: 'rel.py' })).toThrow()
    expect(resolveLiveConfigScript({ ORCA_AUTO_EVOLVE_LIVE_CONFIG: '/abs/live.py' })).toBe(
      '/abs/live.py'
    )
  })
})

describe('parseAutoEvolveLiveRequest', () => {
  it('whitelists the live config actions and rejects malformed payloads', () => {
    expect(parseAutoEvolveLiveRequest({ action: 'snapshot' })).toEqual({ action: 'snapshot' })
    expect(parseAutoEvolveLiveRequest({ action: 'pause' })).toEqual({ action: 'pause' })
    expect(parseAutoEvolveLiveRequest({ action: 'run', mode: 'execute', confirmed: true })).toEqual(
      { action: 'run', mode: 'execute', confirmed: true }
    )
    expect(() => parseAutoEvolveLiveRequest({ action: 'unknown' })).toThrow()
    expect(() => parseAutoEvolveLiveRequest({ action: 'save' })).toThrow()
    expect(() => parseAutoEvolveLiveRequest({ action: 'run', mode: 'invalid' })).toThrow()
    expect(() => parseAutoEvolveLiveRequest({ action: 'renew', days: 0 })).toThrow()
  })
})
