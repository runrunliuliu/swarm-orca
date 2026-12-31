import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COMPUTE_HANDLERS } from './compute'
import type { HandlerContext } from '../dispatch'

const OWNER_ENV_KEYS = [
  'ORCA_WORKTREE_ID',
  'ORCA_RUN_ID',
  'ORCA_TASK_ID',
  'ORCA_TERMINAL_HANDLE'
] as const

let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  savedEnv = {}
  for (const key of OWNER_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const key of OWNER_ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = savedEnv[key]
    }
  }
})

function setEnv(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    process.env[key] = value
  }
}

function envelope(result: unknown) {
  return { id: 'request-1', ok: true, result, _meta: { runtimeId: 'runtime-1' } }
}

async function run(
  key: string,
  flags: [string, string | boolean][] = [],
  options: {
    json?: boolean
    result?: unknown
    respond?: (method: string, params: unknown) => unknown
  } = {}
): Promise<{ call: ReturnType<typeof vi.fn>; output: string }> {
  const call = vi.fn().mockImplementation(async (method: string, params: unknown) =>
    envelope(
      options.respond
        ? options.respond(method, params)
        : (options.result ?? { ok: true })
    )
  )
  const lines: string[] = []
  vi.spyOn(console, 'log').mockImplementation((value: unknown) => {
    lines.push(String(value))
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handler reads only `call`; a real RuntimeClient would resolve runtime metadata and open a socket.
  const client = { call, isRemote: false } as never
  const ctx: HandlerContext = {
    client,
    cwd: '/workspace',
    flags: new Map(flags),
    json: options.json ?? false
  }
  await COMPUTE_HANDLERS[key]!(ctx)
  return { call, output: lines.join('\n') }
}

describe('orca compute CLI handlers', () => {
  it('compute provider calls compute.providers', async () => {
    const { call } = await run('compute provider')
    expect(call).toHaveBeenCalledExactlyOnceWith('compute.providers', {})
  })

  it('compute list forwards --provider', async () => {
    const { call } = await run('compute list', [['provider', 'colab']])
    expect(call).toHaveBeenCalledExactlyOnceWith('compute.list', { provider: 'colab' })
  })

  it('compute up maps flags to action params including owner', async () => {
    const { call } = await run('compute up', [
      ['provider', 'colab'],
      ['tier', 'T4'],
      ['name', 'train-a'],
      ['owner-run', 'run_1']
    ])
    expect(call).toHaveBeenCalledExactlyOnceWith(
      'compute.up',
      {
        provider: 'colab',
        tier: 'T4',
        name: 'train-a',
        owner: { runId: 'run_1' }
      },
      { timeoutMs: 900_000 }
    )
  })

  it('compute up injects owner from the caller Orca/Swarm env context', async () => {
    setEnv({
      ORCA_WORKTREE_ID: 'repo-1::/work/tree',
      ORCA_RUN_ID: 'run_env',
      ORCA_TASK_ID: 'task_env'
    })
    const { call } = await run('compute up', [['tier', 'T4']])
    expect(call).toHaveBeenCalledExactlyOnceWith(
      'compute.up',
      {
        tier: 'T4',
        owner: {
          worktreeId: 'repo-1::/work/tree',
          runId: 'run_env',
          taskId: 'task_env'
        }
      },
      { timeoutMs: 900_000 }
    )
  })

  it('compute up resolves the bound Run via orchestration.runCurrent', async () => {
    setEnv({
      ORCA_WORKTREE_ID: ' repo-1::/work/tree ',
      ORCA_TERMINAL_HANDLE: 'term_worker'
    })
    const { call } = await run('compute up', [['tier', 'T4']], {
      respond: (method) =>
        method === 'orchestration.runCurrent'
          ? { run: { id: 'run_bound' } }
          : { ok: true }
    })
    expect(call).toHaveBeenCalledWith(
      'orchestration.runCurrent',
      { from: 'term_worker' },
      { timeoutMs: 10_000 }
    )
    expect(call).toHaveBeenCalledWith(
      'compute.up',
      {
        tier: 'T4',
        owner: { worktreeId: 'repo-1::/work/tree', runId: 'run_bound' }
      },
      { timeoutMs: 900_000 }
    )
  })

  it('compute up keeps explicit --owner-* flags ahead of env context', async () => {
    setEnv({ ORCA_WORKTREE_ID: 'env-wt', ORCA_RUN_ID: 'run_env' })
    const { call } = await run('compute up', [
      ['tier', 'T4'],
      ['owner-worktree', 'flag-wt'],
      ['owner-run', 'run_flag']
    ])
    expect(call).toHaveBeenCalledExactlyOnceWith(
      'compute.up',
      {
        tier: 'T4',
        owner: { worktreeId: 'flag-wt', runId: 'run_flag' }
      },
      { timeoutMs: 900_000 }
    )
  })

  it('compute up still allocates when runCurrent fails', async () => {
    setEnv({ ORCA_WORKTREE_ID: 'repo-1::/work/tree', ORCA_TERMINAL_HANDLE: 'term_x' })
    const { call } = await run('compute up', [['tier', 'T4']], {
      respond: (method) => {
        if (method === 'orchestration.runCurrent') {
          throw new Error('runtime too old')
        }
        return { ok: true }
      }
    })
    expect(call).toHaveBeenCalledWith(
      'compute.up',
      { tier: 'T4', owner: { worktreeId: 'repo-1::/work/tree' } },
      { timeoutMs: 900_000 }
    )
  })

  it('compute up requires --tier', async () => {
    await expect(run('compute up')).rejects.toMatchObject({ code: 'invalid_argument' })
  })

  it('compute down requires --session', async () => {
    await expect(run('compute down')).rejects.toMatchObject({ code: 'invalid_argument' })
  })

  it('compute down maps --session to providerSessionId', async () => {
    const { call } = await run('compute down', [['session', 'colab:job-1']])
    expect(call).toHaveBeenCalledExactlyOnceWith(
      'compute.down',
      { providerSessionId: 'colab:job-1' },
      { timeoutMs: 900_000 }
    )
  })

  it('compute job maps --op and optional fields', async () => {
    const { call } = await run('compute job', [
      ['op', 'submit'],
      ['session', 'colab:j'],
      ['command', 'python train.py']
    ])
    expect(call).toHaveBeenCalledExactlyOnceWith(
      'compute.job',
      { op: 'submit', providerSessionId: 'colab:j', command: 'python train.py' },
      { timeoutMs: 900_000 }
    )
  })

  it('compute run maps --command/--cwd/--timeout', async () => {
    const { call } = await run('compute run', [
      ['session', 's1'],
      ['command', 'nvidia-smi'],
      ['cwd', '/content'],
      ['timeout', '60']
    ])
    expect(call).toHaveBeenCalledExactlyOnceWith(
      'compute.run',
      {
        providerSessionId: 's1',
        command: 'nvidia-smi',
        cwd: '/content',
        timeoutSec: 60
      },
      { timeoutMs: 900_000 }
    )
  })

  it('compute auth forwards --action and --account', async () => {
    const { call } = await run('compute auth', [
      ['action', 'login'],
      ['account', 'main']
    ])
    expect(call).toHaveBeenCalledExactlyOnceWith('compute.auth', {
      action: 'login',
      account: 'main'
    })
  })

  it('absolutizes --local-path against the caller cwd for sync and pull', async () => {
    const { call: syncCall } = await run('compute sync', [
      ['session', 's1'],
      ['local-path', './src']
    ])
    expect(syncCall).toHaveBeenCalledExactlyOnceWith(
      'compute.sync',
      { providerSessionId: 's1', localPath: '/workspace/src' },
      { timeoutMs: 900_000 }
    )
    const { call: pullCall } = await run('compute pull', [
      ['session', 's1'],
      ['remote-path', '/content/out'],
      ['local-path', 'out']
    ])
    expect(pullCall).toHaveBeenCalledExactlyOnceWith(
      'compute.pull',
      {
        providerSessionId: 's1',
        remotePath: '/content/out',
        localPath: '/workspace/out'
      },
      { timeoutMs: 900_000 }
    )
  })

  it('rejects a non-numeric --timeout', async () => {
    await expect(
      run('compute run', [
        ['session', 's1'],
        ['command', 'ls'],
        ['timeout', 'soon']
      ])
    ).rejects.toMatchObject({ code: 'invalid_argument' })
  })

  it('prints --json output verbatim', async () => {
    const result = { providers: [{ id: 'colab', manifest: { displayName: 'Colab', transport: 'stdio-rpc' } }], problems: [] }
    const { output } = await run('compute provider', [], { json: true, result })
    expect(JSON.parse(output).result).toEqual(result)
  })

  it('formats the provider list for humans', async () => {
    const result = {
      providers: [
        { id: 'colab', manifest: { displayName: 'Google Colab', transport: 'stdio-rpc' } }
      ],
      problems: []
    }
    const { output } = await run('compute provider', [], { result })
    expect(output).toContain('colab  Google Colab  stdio-rpc')
  })

  it('formats session lists for humans', async () => {
    const result = [
      {
        id: 'colab:j1',
        state: 'running',
        tier: 'T4',
        lastActivityAt: '2026-01-01T00:00:00Z',
        keepAlive: true
      }
    ]
    const { output } = await run('compute list', [], { result })
    expect(output).toContain('colab:j1  running  tier=T4')
    expect(output).toContain('keepAlive')
  })
})
