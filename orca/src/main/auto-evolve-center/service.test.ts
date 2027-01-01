import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AUTO_EVOLVE_CENTER_CONFIG_FILENAME,
  disposeAutoEvolveCenterWorker,
  executeAutoEvolveCenterRequest,
  parseAutoEvolveCenterRequest,
  resolveAutoEvolveCenterConfig
} from './service'
import type { AutoEvolveCenterRequest } from '../../shared/auto-evolve-center-types'

const cleanup: string[] = []

afterEach(async () => {
  disposeAutoEvolveCenterWorker()
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('resolveAutoEvolveCenterConfig', () => {
  it('is unconfigured only when both variables are absent', () => {
    expect(resolveAutoEvolveCenterConfig({})).toBeNull()
    expect(() =>
      resolveAutoEvolveCenterConfig({ ORCA_AUTO_EVOLVE_CENTER: '/abs/center.py' })
    ).toThrow()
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
    expect(() => parseAutoEvolveCenterRequest({ action: 'tick-log', path: '/etc/passwd' })).toThrow(
      'invalid request'
    )
    expect(() => parseAutoEvolveCenterRequest({ action: 'tick-log', lines: 0 })).toThrow(
      'invalid request'
    )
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

  it('validates resume-global requests and rejects unconfirmed or forged fields', () => {
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'resume-global',
        repo: 'id:repo-1',
        reason: 'hold cleared'
      })
    ).toThrow('invalid request')
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'resume-global',
        repo: 'id:repo-1',
        reason: 'hold cleared',
        confirmed: true,
        runtimeId: 'forged'
      })
    ).toThrow('invalid request')
    expect(
      parseAutoEvolveCenterRequest({
        action: 'resume-global',
        repo: 'id:repo-1',
        target: 'operator',
        reason: 'hold cleared',
        confirmed: true
      })
    ).toEqual({
      action: 'resume-global',
      repo: 'id:repo-1',
      target: 'operator',
      reason: 'hold cleared',
      confirmed: true
    })
  })

  it('requires a confirmed takeover with a declared process state', () => {
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'takeover',
        repo: 'id:repo-1',
        attemptId: 'attempt-1',
        process: 'unknown',
        reason: 'stuck',
        confirmed: false
      })
    ).toThrow('invalid request')
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'takeover',
        repo: 'id:repo-1',
        attemptId: 'attempt-1',
        process: 'bogus',
        reason: 'stuck',
        confirmed: true
      })
    ).toThrow('invalid request')
    // Trusted-only fields can never ride along on a renderer request.
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'takeover',
        repo: 'id:repo-1',
        attemptId: 'attempt-1',
        process: 'unknown',
        reason: 'stuck',
        confirmed: true,
        runtimeId: 'forged'
      })
    ).toThrow('invalid request')
    expect(
      parseAutoEvolveCenterRequest({
        action: 'takeover',
        repo: 'id:repo-1',
        attemptId: 'attempt-1',
        taskKey: 'task-1',
        process: 'exited',
        reason: 'stuck',
        confirmed: true
      })
    ).toEqual({
      action: 'takeover',
      repo: 'id:repo-1',
      attemptId: 'attempt-1',
      taskKey: 'task-1',
      process: 'exited',
      reason: 'stuck',
      confirmed: true
    })
  })

  it('requires a confirmed authorize-retry bound to repo, taskKey and attemptId', () => {
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'authorize-retry',
        repo: 'id:repo-1',
        taskKey: 'task-1',
        attemptId: 'attempt-1',
        reason: 'reviewed',
        confirmed: false
      })
    ).toThrow('invalid request')
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'authorize-retry',
        repo: 'id:repo-1',
        taskKey: 'task-1',
        attemptId: 'attempt-1',
        reason: 'reviewed',
        confirmed: true,
        runtimeId: 'forged'
      })
    ).toThrow('invalid request')
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'authorize-retry',
        repo: 'id:repo-1',
        attemptId: 'attempt-1',
        reason: 'reviewed',
        confirmed: true
      })
    ).toThrow('invalid request')
    expect(
      parseAutoEvolveCenterRequest({
        action: 'authorize-retry',
        repo: 'id:repo-1',
        taskKey: 'task-1',
        attemptId: 'attempt-1',
        reason: 'reviewed',
        confirmed: true
      })
    ).toEqual({
      action: 'authorize-retry',
      repo: 'id:repo-1',
      taskKey: 'task-1',
      attemptId: 'attempt-1',
      reason: 'reviewed',
      confirmed: true
    })
  })
  it('validates and narrows task-level reverify/review/sync-delivery requests', () => {
    expect(parseAutoEvolveCenterRequest({ action: 'task-reverify', id: 'item-1' })).toEqual({
      action: 'task-reverify',
      id: 'item-1'
    })
    expect(() =>
      parseAutoEvolveCenterRequest({ action: 'task-reverify', id: 'item-1', runtimeId: 'forged' })
    ).toThrow('invalid request')
    expect(
      parseAutoEvolveCenterRequest({
        action: 'task-review',
        id: 'item-1',
        verdict: 'accepted',
        targetBranch: 'main'
      })
    ).toEqual({ action: 'task-review', id: 'item-1', verdict: 'accepted', targetBranch: 'main' })
    expect(() =>
      parseAutoEvolveCenterRequest({ action: 'task-review', id: 'item-1', verdict: 'maybe' })
    ).toThrow('invalid request')
    // Inputs that could fabricate evidence are not in the whitelist.
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'task-review',
        id: 'item-1',
        verdict: 'accepted',
        reviewer: 'forged',
        notes: 'forged'
      })
    ).toThrow('invalid request')
    expect(
      parseAutoEvolveCenterRequest({
        action: 'task-sync-delivery',
        id: 'item-1',
        targetBranch: 'main'
      })
    ).toEqual({ action: 'task-sync-delivery', id: 'item-1', targetBranch: 'main' })
    for (const forged of [
      { headSha: 'abc123' },
      { mergeCommit: 'abc123' },
      { pr: { url: 'https://github.com/acme/demo/pull/9', state: 'merged' } },
      { repo: 'id:x' }
    ]) {
      expect(() =>
        parseAutoEvolveCenterRequest({ action: 'task-sync-delivery', id: 'item-1', ...forged })
      ).toThrow('invalid request')
    }
    // Issue #830: mentor-fix requires the explicit confirmation and accepts
    // no execution coordinates from the renderer.
    expect(
      parseAutoEvolveCenterRequest({
        action: 'task-mentor-fix',
        id: 'item-1',
        confirmed: true,
        reason: 'fix it'
      })
    ).toEqual({ action: 'task-mentor-fix', id: 'item-1', confirmed: true, reason: 'fix it' })
    expect(() =>
      parseAutoEvolveCenterRequest({ action: 'task-mentor-fix', id: 'item-1' })
    ).toThrow('invalid request')
    for (const forged of [
      { worktree: '/tmp/x' },
      { headSha: 'abc123' },
      { agent: 'codex' },
      { confirmed: false }
    ]) {
      expect(() =>
        parseAutoEvolveCenterRequest({
          action: 'task-mentor-fix',
          id: 'item-1',
          confirmed: true,
          ...forged
        })
      ).toThrow('invalid request')
    }
  })

  it('validates delivery-save and rejects server-owned or forged policy fields', () => {
    const policy = {
      schemaVersion: 1,
      enabled: true,
      agent: 'codex',
      model: 'gpt-5.3-codex',
      target: { repo: 'repo-test', remote: 'origin', branch: 'main' },
      integration: 'pr',
      allow: { createPr: true },
      maxConcurrent: 2,
      maxRetries: 1
    }
    expect(
      parseAutoEvolveCenterRequest({ action: 'delivery-save', repo: 'id:repo-test', policy })
    ).toEqual({ action: 'delivery-save', repo: 'id:repo-test', policy })
    // revision/source are server-owned; state-dir paths are never accepted.
    for (const forged of [
      { ...policy, revision: 7 },
      { ...policy, source: 'forged' },
      { ...policy, stateDir: '/tmp/x' }
    ]) {
      expect(() =>
        parseAutoEvolveCenterRequest({
          action: 'delivery-save',
          repo: 'id:repo-test',
          policy: forged
        })
      ).toThrow('invalid request')
    }
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'delivery-save',
        repo: 'id:repo-test',
        policy: { ...policy, schemaVersion: 2 }
      })
    ).toThrow('invalid request')
    expect(() =>
      parseAutoEvolveCenterRequest({ action: 'delivery-save', repo: 'id:repo-test' })
    ).toThrow('invalid request')
  })
})

describe('executeAutoEvolveCenterRequest', () => {
  it.each([
    {
      claimed: true,
      taskKey: 'repo:731',
      generation: 2,
      opKey: 'claim-2',
      stage: 'launching',
      archiveDir: '/archive/attempt-2'
    },
    { claimed: false, reason: 'no_request' }
  ])('preserves delivery-claim results when claimed=$claimed', async (deliveryClaimResult) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-claim-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    const snapshot = { runs: [], items: [], policies: [], deliveryClaimResult }
    await writeFile(script, `print(${JSON.stringify(JSON.stringify(snapshot))})\n`)
    const result = await executeAutoEvolveCenterRequest(
      { action: 'delivery-claim', id: 'item-1' },
      {
        ORCA_AUTO_EVOLVE_CENTER: script,
        ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
        ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
      }
    )
    expect(result).toEqual({ status: 'ok', snapshot })
  })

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
      runs: [
        {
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
        }
      ],
      ticks: [
        {
          id: 'tick-1',
          repo: 'id:repo-1',
          at: 1000,
          mode: 'execute',
          action: 'no_launch',
          kind: 'tick',
          reason: 'no_candidate',
          candidateSupply: supply
        }
      ],
      items: [],
      policies: []
    }
    await writeFile(script, `print(${JSON.stringify(JSON.stringify(snapshot))})\n`)
    const env = {
      ORCA_AUTO_EVOLVE_CENTER: script,
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
      ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
    }
    await expect(executeAutoEvolveCenterRequest({ action: 'snapshot' }, env)).resolves.toEqual({
      status: 'ok',
      snapshot
    })
  })

  it('preserves morning-report cockpit stats across the Center snapshot decoder', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-cockpit-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    const cockpit = {
      generatedAt: 5000,
      day: {
        delivered: 2,
        merged: 1,
        ended: 3,
        failed: 1,
        cancelled: 0,
        takeover: 0,
        zeroTouch: 1,
        assisted: 1,
        unknownTouch: 0,
        leadTimes: [60000, 120000]
      },
      week: {
        delivered: 9,
        merged: 4,
        ended: 12,
        failed: 2,
        cancelled: 1,
        takeover: 0,
        zeroTouch: 5,
        assisted: 4,
        unknownTouch: 0,
        leadTimes: [60000]
      },
      daily: [
        {
          delivered: 1,
          ended: 2,
          failed: 0,
          zeroTouch: 1,
          lead: { p50Ms: 60000, meanMs: 60000, p90Ms: 60000, n: 1 }
        }
      ],
      topFailures: [{ code: 'pytest_timeout', count: 1, issue: 42, taskKey: 'task-1' }],
      attention: {
        count: 1,
        longestWaitMs: 64800000,
        overdueCount: 1,
        overdue: [{ taskKey: 'task-9', issue: 9, waitedMs: 64800000 }]
      }
    }
    const snapshot = {
      runs: [],
      items: [],
      policies: [],
      report: {
        generatedAt: 5000,
        reports: [{ repo: 'id:repo-1', project: 'repo-1', markdown: '# report', cockpit }]
      }
    }
    await writeFile(script, `print(${JSON.stringify(JSON.stringify(snapshot))})\n`)
    const env = {
      ORCA_AUTO_EVOLVE_CENTER: script,
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
      ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
    }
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
    const env = {
      ORCA_AUTO_EVOLVE_CENTER: script,
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
      ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
    }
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
    const env = {
      ORCA_AUTO_EVOLVE_CENTER: script,
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
      ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
    }
    await expect(executeAutoEvolveCenterRequest({ action: 'goals-index' }, env)).resolves.toEqual({
      status: 'ok',
      goalsIndex: [{ repo: 'id:repo-1', goalsVersion: 3, goalCount: 2, deferredCount: 1 }]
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
    const result = await executeAutoEvolveCenterRequest(
      { action: 'snapshot' },
      { ORCA_AUTO_EVOLVE_CENTER_WORKER: '0' },
      dir
    )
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
      ORCA_AUTO_EVOLVE_TICK_LOG: logPath,
      ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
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
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
      ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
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

  it('renews authorization with trusted runtimeId and host config, never renderer-supplied fields', async () => {
    for (const forged of [
      { runtimeId: 'forged' },
      { runtime_id: 'forged' },
      { authorizationFile: '/tmp/x.json' },
      { stateDir: '/tmp' }
    ]) {
      expect(() =>
        parseAutoEvolveCenterRequest({
          action: 'renew-authorization',
          repo: 'id:repo-1',
          confirmed: true,
          ...forged
        })
      ).toThrow('invalid request')
    }
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'renew-authorization',
        repo: 'id:repo-1',
        confirmed: false
      })
    ).toThrow('invalid request')
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'renew-authorization',
        repo: 'id:repo-1',
        confirmed: true,
        maxStarts: 0
      })
    ).toThrow('invalid request')
    expect(() =>
      parseAutoEvolveCenterRequest({
        action: 'renew-authorization',
        repo: 'id:repo-1',
        confirmed: true,
        durationHours: 13
      })
    ).toThrow('invalid request')

    const parsed = parseAutoEvolveCenterRequest({
      action: 'renew-authorization',
      repo: 'id:repo-1',
      maxStarts: 3,
      durationHours: 6,
      confirmed: true
    })

    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-renew-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    const hostConfig = path.join(dir, 'auto-evolve-host.json')
    await writeFile(
      script,
      [
        'import json, sys',
        'assert sys.argv[sys.argv.index("--runtime-id") + 1] == "rt-renew-1"',
        'assert "--expected-provider-identity" not in sys.argv',
        `assert sys.argv[sys.argv.index("--host-config") + 1] == ${JSON.stringify(hostConfig)}`,
        'print(json.dumps({"runs": [], "items": [], "policies": []}))'
      ].join('\n')
    )
    const env = {
      ORCA_AUTO_EVOLVE_CENTER: script,
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
      ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
    }

    await expect(executeAutoEvolveCenterRequest(parsed, env)).rejects.toThrow(
      'runtime context unavailable'
    )

    const result = await executeAutoEvolveCenterRequest(parsed, env, dir, {
      getRuntimeId: () => 'rt-renew-1',
      showRepo: async () => ({ id: 'repo-1', connectionId: null }),
      getRepoSlug: async () => ({ owner: 'acme', repo: 'demo' })
    })
    expect(result).toEqual({
      status: 'ok',
      snapshot: { runs: [], items: [], policies: [] }
    })
  })

  it('preserves optional decision.context fields on snapshot parsing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-ctx-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    const snapshot = {
      runs: [],
      items: [
        {
          id: 'item-perm-1',
          repo: 'repo-a',
          issue: 419,
          title: 'Fix permission surfacing',
          state: 'NeedsDecision',
          kind: 'decision',
          reason: 'permission',
          head: 'abc123',
          agent: 'codex',
          modelId: 'gpt-6.2-sol',
          poolId: 'codex_code_plan',
          issueUrl: 'https://github.com/example/repo/issues/419',
          baselineOk: true,
          authorizationOk: true,
          budgetOk: true,
          decision: {
            key: 'perm:419:term_1',
            question: 'Agent waiting for permission approval',
            options: ['continue', 'keep_waiting'],
            validUntil: 9_999_999_999_999,
            type: 'permission',
            impact: 'blocks attempt',
            recommended: 'continue',
            comparison: {},
            consequence: '',
            evidence: 'terminal.agentStatus=permission',
            rollback: '',
            reversibility: 'reversible',
            context: {
              worktreeId: 'repo-1::/tmp/wt-419',
              terminalHandle: 'term_1',
              agentStatus: { status: 'permission', isRunningAgent: true }
            }
          }
        }
      ],
      policies: []
    }
    await writeFile(script, `print(${JSON.stringify(JSON.stringify(snapshot))})\n`)

    const result = await executeAutoEvolveCenterRequest(
      { action: 'snapshot' },
      {
        ORCA_AUTO_EVOLVE_CENTER: script,
        ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
        ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
      }
    )
    expect(result).toEqual({ status: 'ok', snapshot })
  })

  const snapshot = {
    runs: [],
    items: [
      {
        id: 'item-1',
        repo: 'id:repo-1',
        issue: 605,
        title: 'Historical failure now merged',
        state: 'Failed',
        kind: 'notification',
        reason: 'attempt_failed',
        head: 'feedface',
        baselineOk: false,
        authorizationOk: false,
        budgetOk: false,
        taskFlow: {
          state: 'merged',
          reason: null,
          headSha: 'feedface',
          review: 'accepted',
          verification: 'passed',
          recordCount: 3,
          sourceAttemptId: 'attempt-1',
          reverifyEligible: null,
          commit: 'feedface',
          prUrl: 'https://github.com/acme/demo/pull/9',
          targetBranch: 'main',
          mergedAt: 123_456
        }
      }
    ],
    policies: []
  }
  const taskActions: AutoEvolveCenterRequest[] = [
    { action: 'task-reverify', id: 'item-1' },
    { action: 'task-review', id: 'item-1', verdict: 'accepted', targetBranch: 'main' },
    { action: 'task-sync-delivery', id: 'item-1', targetBranch: 'main' }
  ]
  it.each(taskActions)(
    'preserves item.taskFlow and forwards $action to the backend',
    async (request) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-taskflow-'))
      cleanup.push(dir)
      const script = path.join(dir, 'center.py')
      await writeFile(
        script,
        [
          'import json, sys',
          'req = json.loads(sys.argv[sys.argv.index("--request") + 1])',
          `assert req == ${JSON.stringify(request)}, req`,
          `print(${JSON.stringify(JSON.stringify(snapshot))})`
        ].join('\n')
      )
      const result = await executeAutoEvolveCenterRequest(request, {
        ORCA_AUTO_EVOLVE_CENTER: script,
        ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
        ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
      })
      expect(result).toEqual({ status: 'ok', snapshot })
    }
  )

  // AD6 (issue #701): the queue projection and the op receipts must survive
  // the snapshot schema — a stripped `deliveryQueueResult` would read as a
  // silent no-op, and a stripped `deliveryQueue` would hide the stage.
  const queueSnapshot = {
    runs: [],
    items: [
      {
        id: 'item-q1',
        repo: 'id:repo-1',
        issue: 701,
        title: 'Queued delivery',
        state: 'Accepted',
        kind: 'delivery',
        reason: 'accepted_pending_delivery',
        head: 'feedface',
        baselineOk: true,
        authorizationOk: true,
        budgetOk: true,
        deliveryQueue: {
          requestKey: 'req-1',
          stage: 'blocked',
          bucket: 'blocked',
          agent: 'claude',
          model: 'opus',
          operations: ['retry'],
          humanNeeded: true,
          attention: 'delivery_model_mismatch',
          claims: 1,
          stageAt: 123_456
        }
      }
    ],
    policies: [],
    deliveryQueueResult: {
      action: 'delivery-retry',
      taskKey: 'task-1',
      retried: true,
      stage: 'pending',
      requestKey: 'req-1'
    },
    deliveryClaimResult: {
      claimed: false,
      reason: 'no_request'
    }
  }
  const queueActions: AutoEvolveCenterRequest[] = [
    { action: 'delivery-promote', id: 'item-q1', requestKey: 'req-1' },
    { action: 'delivery-retry', id: 'item-q1', requestKey: 'req-1' }
  ]
  it.each(queueActions)(
    'preserves item.deliveryQueue and forwards $action to the backend',
    async (request) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-queue-'))
      cleanup.push(dir)
      const script = path.join(dir, 'center.py')
      await writeFile(
        script,
        [
          'import json, sys',
          'req = json.loads(sys.argv[sys.argv.index("--request") + 1])',
          `assert req == ${JSON.stringify(request)}, req`,
          `print(${JSON.stringify(JSON.stringify(queueSnapshot))})`
        ].join('\n')
      )
      const result = await executeAutoEvolveCenterRequest(request, {
        ORCA_AUTO_EVOLVE_CENTER: script,
        ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
        ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
      })
      expect(result).toEqual({ status: 'ok', snapshot: queueSnapshot })
    }
  )

  it('correlates renderer context to python sidecar records in the NDJSON sink', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-diag-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    await writeFile(
      script,
      [
        'import json, os',
        'path = os.environ.get("AUTO_EVOLVE_CENTER_DIAGNOSTICS_FILE")',
        'assert path, "missing diagnostics file"',
        'os.makedirs(os.path.dirname(path), exist_ok=True)',
        'record = {"type": "auto-evolve-center.python", "requestId": os.environ["AUTO_EVOLVE_CENTER_REQUEST_ID"], "trigger": os.environ["AUTO_EVOLVE_CENTER_TRIGGER"], "stage": "total", "durationMs": 1.5}',
        'with open(path, "a", encoding="utf-8") as handle:',
        '    handle.write(json.dumps(record) + "\\n")',
        'print(json.dumps({"runs": [], "items": [], "policies": []}))'
      ].join('\n')
    )
    const env = {
      ORCA_AUTO_EVOLVE_CENTER: script,
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
      ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
    }
    const requestId = 'req-diag-0001'
    const result = await executeAutoEvolveCenterRequest(
      { action: 'snapshot' },
      env,
      dir,
      undefined,
      { requestId, trigger: 'page-action' }
    )
    expect(result).toEqual({ status: 'ok', snapshot: { runs: [], items: [], policies: [] } })

    const sink = path.join(dir, 'logs', 'auto-evolve-center.ndjson')
    const records = (await readFile(sink, 'utf8'))
      .trim()
      .split('\n')
      .map((line): Record<string, unknown> => JSON.parse(line))
    const pythonRecord = records.find((record) => record.source === 'python')
    expect(pythonRecord).toMatchObject({
      type: 'auto-evolve-center.python',
      requestId,
      trigger: 'page-action',
      stage: 'total'
    })
    const requestRecord = records.find((record) => record.type === 'auto-evolve-center.request')
    expect(requestRecord).toMatchObject({
      requestId,
      trigger: 'page-action',
      action: 'snapshot',
      outcome: 'ok'
    })
    expect(typeof requestRecord?.subprocessMs).toBe('number')
    expect(existsSync(path.join(dir, 'logs', 'auto-evolve-center', `${requestId}.ndjson`))).toBe(
      false
    )
  })

  it('does not persist routine feed-poll snapshots unless sampled or slow', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-poll-'))
    cleanup.push(dir)
    const script = path.join(dir, 'center.py')
    await writeFile(
      script,
      'import json\nprint(json.dumps({"runs": [], "items": [], "policies": []}))\n'
    )
    const env = {
      ORCA_AUTO_EVOLVE_CENTER: script,
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
      ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
    }
    const sink = path.join(dir, 'logs', 'auto-evolve-center.ndjson')

    await executeAutoEvolveCenterRequest({ action: 'snapshot' }, env, dir, undefined, {
      requestId: 'req-poll-0001',
      trigger: 'feed-poll'
    })
    expect(existsSync(sink)).toBe(false)

    await executeAutoEvolveCenterRequest({ action: 'snapshot' }, env, dir, undefined, {
      requestId: 'req-manual-01',
      trigger: 'manual-refresh'
    })
    expect(existsSync(sink)).toBe(true)
  })

  it('serves requests through the persistent worker and records transport', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-worker-'))
    cleanup.push(dir)
    const script = path.join(__dirname, '__fixtures__', 'fake-center.py')
    const env = { ORCA_AUTO_EVOLVE_CENTER: script, ORCA_AUTO_EVOLVE_STATE_DIRS: dir }

    for (const requestId of ['req-worker-01', 'req-worker-02']) {
      const result = await executeAutoEvolveCenterRequest(
        { action: 'snapshot' },
        env,
        dir,
        undefined,
        { requestId, trigger: 'manual-refresh' }
      )
      expect(result.status).toBe('ok')
    }

    const sink = path.join(dir, 'logs', 'auto-evolve-center.ndjson')
    const records = (await readFile(sink, 'utf8'))
      .trim()
      .split('\n')
      .map((line): Record<string, unknown> => JSON.parse(line))
    const requestRecords = records.filter((r) => r.type === 'auto-evolve-center.request')
    expect(requestRecords).toHaveLength(2)
    expect(requestRecords.every((r) => r.transport === 'worker')).toBe(true)
    const pythonRecords = records.filter((r) => r.source === 'python')
    expect(pythonRecords.map((r) => r.requestId)).toEqual(['req-worker-01', 'req-worker-02'])
  })

  it('falls back to one-shot when the deployed script lacks --serve-stdio', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-legacy-'))
    cleanup.push(dir)
    const script = path.join(__dirname, '__fixtures__', 'fake-center-legacy.py')
    const env = { ORCA_AUTO_EVOLVE_CENTER: script, ORCA_AUTO_EVOLVE_STATE_DIRS: dir }

    for (const requestId of ['req-legacy-01', 'req-legacy-02']) {
      const result = await executeAutoEvolveCenterRequest(
        { action: 'snapshot' },
        env,
        dir,
        undefined,
        { requestId, trigger: 'manual-refresh' }
      )
      expect(result.status).toBe('ok')
    }

    const sink = path.join(dir, 'logs', 'auto-evolve-center.ndjson')
    const records = (await readFile(sink, 'utf8'))
      .trim()
      .split('\n')
      .map((line): Record<string, unknown> => JSON.parse(line))
    const requestRecords = records.filter((r) => r.type === 'auto-evolve-center.request')
    expect(requestRecords.every((r) => r.transport === 'one-shot')).toBe(true)
    // The legacy script has no sidecar channel; pythonRecords stays absent.
    expect(records.some((r) => r.source === 'python')).toBe(false)
  })

  it('honors ORCA_AUTO_EVOLVE_CENTER_WORKER=0 as a one-shot pin', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'auto-evolve-center-pin-'))
    cleanup.push(dir)
    const script = path.join(__dirname, '__fixtures__', 'fake-center.py')
    const env = {
      ORCA_AUTO_EVOLVE_CENTER: script,
      ORCA_AUTO_EVOLVE_STATE_DIRS: dir,
      ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
    }
    const result = await executeAutoEvolveCenterRequest(
      { action: 'snapshot' },
      env,
      dir,
      undefined,
      { requestId: 'req-pin-0001', trigger: 'manual-refresh' }
    )
    expect(result.status).toBe('ok')
    const sink = path.join(dir, 'logs', 'auto-evolve-center.ndjson')
    const records = (await readFile(sink, 'utf8'))
      .trim()
      .split('\n')
      .map((line): Record<string, unknown> => JSON.parse(line))
    expect(records.find((r) => r.type === 'auto-evolve-center.request')?.transport).toBe(
      'one-shot'
    )
  })
})
