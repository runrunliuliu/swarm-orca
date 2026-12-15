import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  executeAutoEvolveCenterRequest,
  parseAutoEvolveCenterRequest,
  resolveAutoEvolveCenterConfig
} from './service'

const cleanup: string[] = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('resolveAutoEvolveCenterConfig', () => {
  it('is unconfigured only when both variables are absent', () => {
    expect(resolveAutoEvolveCenterConfig({})).toBeNull()
    expect(() => resolveAutoEvolveCenterConfig({ ORCA_AUTO_EVOLVE_CENTER: '/abs/center.py' })).toThrow()
    expect(() =>
      resolveAutoEvolveCenterConfig({
        ORCA_AUTO_EVOLVE_CENTER: '/abs/center.py',
        ORCA_AUTO_EVOLVE_STATE_DIRS: 'relative/state'
      })
    ).toThrow()
  })

  it('dedupes absolute state directories in their configured order', () => {
    const config = resolveAutoEvolveCenterConfig({
      ORCA_AUTO_EVOLVE_CENTER: '/abs/center.py',
      ORCA_AUTO_EVOLVE_STATE_DIRS: ['/state/a', '/state/b', '/state/a'].join(path.delimiter)
    })
    expect(config).toEqual({ scriptPath: '/abs/center.py', stateDirs: ['/state/a', '/state/b'] })
  })
})

describe('parseAutoEvolveCenterRequest', () => {
  it('rejects the dispatch-internal recheck action and unconfirmed decisions', () => {
    expect(() => parseAutoEvolveCenterRequest({ action: 'recheck' })).toThrow()
    expect(() =>
      parseAutoEvolveCenterRequest({ action: 'decide', ids: ['i1'], choice: 'a', scope: 'once' })
    ).toThrow()
  })
})

describe('executeAutoEvolveCenterRequest', () => {
  it('rejects a snapshot whose nested items do not match the wire contract', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    await writeFile(
      script,
      'import json\nprint(json.dumps({"runs": [], "items": [{"id": "x"}], "policies": []}))\n'
    )
    const env = { ORCA_AUTO_EVOLVE_CENTER: script, ORCA_AUTO_EVOLVE_STATE_DIRS: dir }
    await expect(executeAutoEvolveCenterRequest({ action: 'snapshot' }, env)).rejects.toThrow(
      'malformed snapshot output'
    )
  })
})
