import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { discoverComputeProviders } from './provider-registry'

const cleanups: string[] = []

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'compute-registry-'))
  cleanups.push(dir)
  return dir
}

function installProvider(
  homeDir: string,
  id: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {}
): void {
  const dir = join(homeDir, '.orca', 'compute', 'providers', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'provider.json'), JSON.stringify(manifest))
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content)
  }
}

const VALID_MANIFEST = {
  schemaVersion: 1,
  id: 'fake',
  displayName: 'Fake Provider',
  transport: 'oneshot',
  command: ['node', './adapter.mjs']
}

afterEach(() => {
  for (const dir of cleanups.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('discoverComputeProviders', () => {
  it('discovers a valid provider under ~/.orca/compute/providers', () => {
    const home = makeHome()
    installProvider(home, 'fake', VALID_MANIFEST, { 'adapter.mjs': '// adapter\n' })
    const result = discoverComputeProviders({ homeDir: home, env: {} })
    expect(result.problems).toEqual([])
    expect(result.providers).toHaveLength(1)
    expect(result.providers[0].id).toBe('fake')
    expect(result.providers[0].manifest.transport).toBe('oneshot')
  })

  it('reports invalid JSON and schema violations as problems, not providers', () => {
    const home = makeHome()
    const root = join(home, '.orca', 'compute', 'providers')
    mkdirSync(join(root, 'bad-json'), { recursive: true })
    writeFileSync(join(root, 'bad-json', 'provider.json'), '{not json')
    mkdirSync(join(root, 'unreadable', 'provider.json'), { recursive: true })
    installProvider(home, 'bad-id', { ...VALID_MANIFEST, id: 'Bad_ID' }, { 'adapter.mjs': '' })
    const result = discoverComputeProviders({ homeDir: home, env: {} })
    expect(result.providers).toEqual([])
    expect(result.problems.map((p) => p.code).sort()).toEqual([
      'PROVIDER_INVALID',
      'PROVIDER_INVALID',
      'UNREADABLE'
    ])
  })

  it('rejects a manifest whose command entry does not exist', () => {
    const home = makeHome()
    installProvider(home, 'ghost', {
      ...VALID_MANIFEST,
      id: 'ghost',
      command: ['./missing-adapter.mjs']
    })
    const result = discoverComputeProviders({ homeDir: home, env: {} })
    expect(result.providers).toEqual([])
    expect(result.problems[0].message).toContain('command entry not found')
  })

  it('rejects a manifest whose interpreter script argument is missing', () => {
    const home = makeHome()
    installProvider(home, 'noscript', {
      ...VALID_MANIFEST,
      id: 'noscript',
      command: ['node', './missing-adapter.mjs']
    })
    const result = discoverComputeProviders({ homeDir: home, env: {} })
    expect(result.providers).toEqual([])
    expect(result.problems[0].code).toBe('PROVIDER_INVALID')
    expect(result.problems[0].message).toContain('script argument missing')
  })

  it('scans ORCA_COMPUTE_PROVIDER_DIRS and lets extra dirs shadow builtin ids', () => {
    const home = makeHome()
    installProvider(home, 'fake', { ...VALID_MANIFEST, displayName: 'Builtin' }, { 'adapter.mjs': '' })
    const extra = mkdtempSync(join(tmpdir(), 'compute-extra-'))
    cleanups.push(extra)
    const extraProviderDir = join(extra, 'fake')
    mkdirSync(extraProviderDir, { recursive: true })
    writeFileSync(
      join(extraProviderDir, 'provider.json'),
      JSON.stringify({ ...VALID_MANIFEST, displayName: 'Shadow' })
    )
    writeFileSync(join(extraProviderDir, 'adapter.mjs'), '')
    const result = discoverComputeProviders({
      homeDir: home,
      env: { ORCA_COMPUTE_PROVIDER_DIRS: extra }
    })
    expect(result.providers).toHaveLength(1)
    expect(result.providers[0].manifest.displayName).toBe('Shadow')
  })

  it('ignores directories without provider.json', () => {
    const home = makeHome()
    mkdirSync(join(home, '.orca', 'compute', 'providers', 'not-a-provider'), { recursive: true })
    const result = discoverComputeProviders({ homeDir: home, env: {} })
    expect(result.providers).toEqual([])
    expect(result.problems).toEqual([])
  })
})
