import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AUTO_EVOLVE_CENTER_CONFIG_FILENAME,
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

  it('falls back to auto-evolve-center.json in userDataDir and lets env override it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-cfg-'))
    cleanup.push(dir)
    expect(resolveAutoEvolveCenterConfig({}, dir)).toBeNull()

    const configPath = path.join(dir, AUTO_EVOLVE_CENTER_CONFIG_FILENAME)
    await writeFile(
      configPath,
      JSON.stringify({
        schemaVersion: 1,
        scriptPath: '/abs/from-file.py',
        stateDirs: ['/state/a', '/state/b', '/state/a']
      })
    )
    expect(resolveAutoEvolveCenterConfig({}, dir)).toEqual({
      scriptPath: '/abs/from-file.py',
      stateDirs: ['/state/a', '/state/b']
    })
    expect(
      resolveAutoEvolveCenterConfig(
        {
          ORCA_AUTO_EVOLVE_CENTER: '/abs/from-env.py',
          ORCA_AUTO_EVOLVE_STATE_DIRS: '/state/env'
        },
        dir
      )
    ).toEqual({
      scriptPath: '/abs/from-env.py',
      stateDirs: ['/state/env']
    })
  })

  it('rejects malformed or relative auto-evolve-center.json configs', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-bad-'))
    cleanup.push(dir)
    const configPath = path.join(dir, AUTO_EVOLVE_CENTER_CONFIG_FILENAME)

    await writeFile(configPath, 'not json')
    expect(() => resolveAutoEvolveCenterConfig({}, dir)).toThrow('not valid JSON')

    await writeFile(
      configPath,
      JSON.stringify({
        schemaVersion: 1,
        scriptPath: 'relative/center.py',
        stateDirs: ['/state/a']
      })
    )
    expect(() => resolveAutoEvolveCenterConfig({}, dir)).toThrow('absolute scriptPath')
  })
})

describe('parseAutoEvolveCenterRequest', () => {
  it('rejects the dispatch-internal recheck action and unconfirmed decisions', () => {
    expect(() => parseAutoEvolveCenterRequest({ action: 'recheck' })).toThrow()
    expect(() =>
      parseAutoEvolveCenterRequest({ action: 'decide', ids: ['i1'], choice: 'a', scope: 'once' })
    ).toThrow()
  })

  it('rejects renderer-supplied paths on tick-log and unconfirmed resume-pool requests', () => {
    expect(() =>
      parseAutoEvolveCenterRequest({ action: 'tick-log', path: '/etc/passwd' })
    ).toThrow('invalid request')
    expect(() =>
      parseAutoEvolveCenterRequest({ action: 'tick-log', lines: 0 })
    ).toThrow('invalid request')
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'resume-pool',
        repo: 'id:repo-1',
        poolId: 'pool-a',
        reason: 'recovered',
        confirmed: false
      })
    ).toThrow('invalid request')
    expect(
      parseAutoEvolveCenterRequest({
        action: 'resume-pool',
        repo: 'id:repo-1',
        poolId: 'pool-a',
        reason: 'recovered',
        confirmed: true
      })
    ).toEqual({
      action: 'resume-pool',
      repo: 'id:repo-1',
      poolId: 'pool-a',
      reason: 'recovered',
      confirmed: true
    })
  })
})

describe('executeAutoEvolveCenterRequest', () => {
  it('preserves candidate summaries across the Center snapshot decoder', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-candidates-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    const supply = {
      planAt: 1000,
      authorized: 1,
      launchable: 0,
      waiting: 0,
      excluded: 1,
      reasons: [{ code: 'acceptance_missing', count: 1, issues: [] }]
    }
    const snapshot = {
      runs: [{
        repo: 'id:repo-1',
        grantedAt: 500,
        deadlineAt: 5000,
        startsUsed: 0,
        maxStarts: 1,
        paused: false,
        policyBlocked: true,
        availablePoolCount: 1,
        heldSlots: 0,
        planExpiresAt: 3000,
        candidateSupply: supply
      }],
      ticks: [{
        id: 'tick-1',
        repo: 'id:repo-1',
        at: 1000,
        mode: 'execute',
        action: 'no_launch',
        kind: 'tick',
        reason: 'no_candidate',
        candidateSupply: supply
      }],
      items: [],
      policies: []
    }
    await writeFile(script, `print(${JSON.stringify(JSON.stringify(snapshot))})\n`)
    const env = { ORCA_AUTO_EVOLVE_CENTER: script, ORCA_AUTO_EVOLVE_STATE_DIRS: dir }
    await expect(executeAutoEvolveCenterRequest({ action: 'snapshot' }, env)).resolves.toEqual({
      status: 'ok',
      snapshot
    })
  })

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

  it('returns the goals index for goals-index and rejects malformed output', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-goals-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    await writeFile(
      script,
      'import json\nprint(json.dumps([{"repo": "id:repo-1", "goalsVersion": 3, "goalCount": 2, "deferredCount": 1}]))\n'
    )
    const env = { ORCA_AUTO_EVOLVE_CENTER: script, ORCA_AUTO_EVOLVE_STATE_DIRS: dir }
    await expect(executeAutoEvolveCenterRequest({ action: 'goals-index' }, env)).resolves.toEqual({
      status: 'ok',
      goalsIndex: [
        { repo: 'id:repo-1', goalsVersion: 3, goalCount: 2, deferredCount: 1 }
      ]
    })

    await writeFile(script, 'import json\nprint(json.dumps({"not": "a list"}))\n')
    await expect(executeAutoEvolveCenterRequest({ action: 'goals-index' }, env)).rejects.toThrow(
      'malformed goals index output'
    )
  })

  it('executes using auto-evolve-center.json when env vars are absent', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-exec-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    await writeFile(
      script,
      'import json\nprint(json.dumps({"runs": [], "items": [], "policies": []}))\n'
    )
    await writeFile(
      path.join(dir, AUTO_EVOLVE_CENTER_CONFIG_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        scriptPath: script,
        stateDirs: [dir]
      })
    )
    const result = await executeAutoEvolveCenterRequest({ action: 'snapshot' }, {}, dir)
    expect(result).toEqual({ status: 'ok', snapshot: { runs: [], items: [], policies: [] } })
  })

  it('passes trusted tickLogPath via --tick-log and validates tick-log output', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-ticklog-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    const logPath = path.join(dir, 'tick.log')
    await writeFile(
      script,
      [
        'import json, sys',
        'assert "--tick-log" in sys.argv',
        'idx = sys.argv.index("--tick-log")',
        `assert sys.argv[idx + 1] == ${JSON.stringify(logPath)}`,
        'print(json.dumps({"configured": True, "available": True, "truncated": False, "updatedAt": 123, "error": None, "entries": [{"lineNumber": 1, "raw": "ok", "parsed": None}]}))'
      ].join('\n')
    )
    const env = {
      ORCA_AUTO_EVOLVE_CENTER: script,
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
      ORCA_AUTO_EVOLVE_TICK_LOG: logPath
    }
    const result = await executeAutoEvolveCenterRequest({ action: 'tick-log', lines: 50 }, env)
    expect(result).toEqual({
      status: 'ok',
      tickLog: {
        configured: true,
        available: true,
        truncated: false,
        updatedAt: 123,
        error: null,
        entries: [{ lineNumber: 1, raw: 'ok', parsed: null }]
      }
    })
    expect(() =>
      resolveAutoEvolveCenterConfig({
        ORCA_AUTO_EVOLVE_CENTER: script,
        ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
        ORCA_AUTO_EVOLVE_TICK_LOG: 'relative/tick.log'
      })
    ).toThrow('ORCA_AUTO_EVOLVE_TICK_LOG')
  })

  it('rejects forged runtimeId from renderer and passes trusted runtimeId from main process', async () => {
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'rebind-runtime',
        repo: 'id:repo-1',
        reason: 'restarted',
        confirmed: true,
        runtimeId: 'forged-by-renderer'
      })
    ).toThrow('invalid request')

    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'rebind-runtime',
        repo: 'id:repo-1',
        reason: 'restarted',
        confirmed: false
      })
    ).toThrow('invalid request')

    const parsed = parseAutoEvolveCenterRequest({
      action: 'rebind-runtime',
      repo: 'id:repo-1',
      reason: 'orca restarted',
      confirmed: true
    })
    expect(parsed).toEqual({
      action: 'rebind-runtime',
      repo: 'id:repo-1',
      reason: 'orca restarted',
      confirmed: true
    })

    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-rebind-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    await writeFile(
      script,
      [
        'import json, sys',
        'rid = sys.argv[sys.argv.index("--runtime-id") + 1]',
        'ident = json.loads(sys.argv[sys.argv.index("--expected-provider-identity") + 1])',
        'assert rid == "rt-trusted-123"',
        'assert ident == {"provider": "github", "host": "github.com", "owner": "acme", "repo": "demo"}',
        'print(json.dumps({"runs": [], "stops": [], "items": [], "policies": []}))'
      ].join('\n')
    )
    const env = {
      ORCA_AUTO_EVOLVE_CENTER: script,
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir
    }

    await expect(executeAutoEvolveCenterRequest(parsed, env)).rejects.toThrow(
      'runtime context unavailable'
    )

    const result = await executeAutoEvolveCenterRequest(parsed, env, undefined, {
      getRuntimeId: () => 'rt-trusted-123',
      showRepo: async () => ({ id: 'repo-1', connectionId: null }),
      getRepoSlug: async () => ({ owner: 'acme', repo: 'demo' })
    })
    expect(result).toEqual({
      status: 'ok',
      snapshot: { runs: [], stops: [], items: [], policies: [] }
    })
  })
})
