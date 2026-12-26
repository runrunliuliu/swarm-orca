import { describe, expect, it, vi } from 'vitest'
import { eraseRpcMethods, type RpcContext } from '../core'
import { TERMINAL_METHODS } from './terminal'

describe('terminal.create RPC idempotency', () => {
  it('scopes the mutation key to the authenticated paired device and worktree', async () => {
    const terminal = { handle: 'terminal-1', worktreeId: 'worktree-1', title: null }
    const createTerminal = vi.fn(async () => terminal)
    const dedupeTerminalCreate = vi.fn(
      async (
        _clientIdentity: string,
        _worktree: string | undefined,
        _mutationId: string | undefined,
        _reconcileExisting: boolean,
        run: (worktree: string | undefined, handle: string | undefined) => Promise<typeof terminal>
      ) => run('id:worktree-1', 'term_stable')
    )
    const method = eraseRpcMethods(TERMINAL_METHODS).find(
      (candidate) => candidate.name === 'terminal.create'
    )
    if (!method) {
      throw new Error('terminal.create method missing')
    }

    const result = await method.handler(
      {
        worktree: 'id:worktree-1',
        clientMutationId: 'mutation-1',
        command: 'pwsh',
        resumeProviderSession: {
          key: 'session_id',
          id: 'session-1',
          transcriptPath: 'C:\\Users\\example\\.codex\\sessions\\rollout.jsonl'
        }
      },
      {
        runtime: { createTerminal, dedupeTerminalCreate },
        pairedDeviceId: 'device-a',
        clientId: 'bearer-token'
      } as unknown as RpcContext,
      vi.fn()
    )

    expect(dedupeTerminalCreate).toHaveBeenCalledWith(
      'device-a',
      'id:worktree-1',
      'mutation-1',
      false,
      expect.any(Function)
    )
    expect(createTerminal).toHaveBeenCalledWith(
      'id:worktree-1',
      expect.objectContaining({
        command: 'pwsh',
        preAllocatedHandle: 'term_stable',
        resumeProviderSession: {
          key: 'session_id',
          id: 'session-1',
          transcriptPath: 'C:\\Users\\example\\.codex\\sessions\\rollout.jsonl'
        }
      })
    )
    expect(result).toEqual({ terminal })
  })

  it('does not let a paired focused create navigate the host by default', async () => {
    const terminal = { handle: 'terminal-focused', worktreeId: 'worktree-1', title: null }
    const createTerminal = vi.fn(async () => terminal)
    const dedupeTerminalCreate = vi.fn(
      async (
        _clientIdentity: string,
        _worktree: string | undefined,
        _mutationId: string | undefined,
        _reconcileExisting: boolean,
        run: (worktree: string | undefined, handle: string | undefined) => Promise<typeof terminal>
      ) => run('id:worktree-1', undefined)
    )
    const method = eraseRpcMethods(TERMINAL_METHODS).find(
      (candidate) => candidate.name === 'terminal.create'
    )
    if (!method) {
      throw new Error('terminal.create method missing')
    }

    await method.handler(
      {
        worktree: 'id:worktree-1',
        presentation: 'focused',
        focus: true,
        activate: true
      },
      {
        runtime: { createTerminal, dedupeTerminalCreate },
        pairedDeviceId: 'device-b',
        clientKind: 'runtime'
      } as unknown as RpcContext,
      vi.fn()
    )

    expect(createTerminal).toHaveBeenCalledWith(
      'id:worktree-1',
      expect.objectContaining({
        presentation: 'background',
        focus: false,
        activate: false
      })
    )
  })

  it('preserves focus for an in-process caller', async () => {
    const createTerminal = vi.fn(async () => ({ handle: 'terminal-host' }))
    const dedupeTerminalCreate = vi.fn(
      async (
        _owner: string,
        _worktree: string | undefined,
        _mutationId: string | undefined,
        _reconcile: boolean,
        run: (worktree: string | undefined, handle: string | undefined) => Promise<unknown>
      ) => run('id:worktree-1', undefined)
    )
    const method = eraseRpcMethods(TERMINAL_METHODS).find(
      (candidate) => candidate.name === 'terminal.create'
    )
    if (!method) {
      throw new Error('terminal.create method missing')
    }

    await method.handler(
      { worktree: 'id:worktree-1', presentation: 'focused', focus: true, activate: true },
      {
        runtime: { createTerminal, dedupeTerminalCreate }
      } as unknown as RpcContext,
      vi.fn()
    )

    expect(createTerminal).toHaveBeenCalledWith(
      'id:worktree-1',
      expect.objectContaining({ presentation: 'focused', focus: true, activate: true })
    )
  })

  it('forwards surfaceOwner only when the caller asks for the silent-visible create', async () => {
    const createTerminal = vi.fn(async () => ({ handle: 'terminal-silent' }))
    const dedupeTerminalCreate = vi.fn(
      async (
        _owner: string,
        _worktree: string | undefined,
        _mutationId: string | undefined,
        _reconcile: boolean,
        run: (worktree: string | undefined, handle: string | undefined) => Promise<unknown>
      ) => run('id:worktree-1', undefined)
    )
    const runtime = { createTerminal, dedupeTerminalCreate }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the stub implements only the runtime surface terminal.create reaches, matching the file's existing RpcContext casts.
    const context = { runtime } as unknown as RpcContext
    const method = eraseRpcMethods(TERMINAL_METHODS).find(
      (candidate) => candidate.name === 'terminal.create'
    )
    if (!method) {
      throw new Error('terminal.create method missing')
    }

    await method.handler(
      { worktree: 'id:worktree-1', startupAgent: 'codex', surfaceOwner: false },
      context,
      vi.fn()
    )
    expect(createTerminal).toHaveBeenCalledWith(
      'id:worktree-1',
      expect.objectContaining({ surfaceOwner: false })
    )

    await method.handler(
      { worktree: 'id:worktree-1', startupAgent: 'codex', surfaceOwner: true },
      context,
      vi.fn()
    )
    expect(createTerminal).toHaveBeenLastCalledWith(
      'id:worktree-1',
      expect.not.objectContaining({ surfaceOwner: expect.anything() })
    )
  })

  it('passes startup agent launch options through to the runtime', async () => {
    const terminal = { handle: 'terminal-agent', worktreeId: 'worktree-1', title: null }
    const createTerminal = vi.fn(async () => terminal)
    const dedupeTerminalCreate = vi.fn(
      async (
        _owner: string,
        _worktree: string | undefined,
        _mutationId: string | undefined,
        _reconcile: boolean,
        run: (worktree: string | undefined, handle: string | undefined) => Promise<typeof terminal>
      ) => run('id:worktree-1', undefined)
    )
    const method = eraseRpcMethods(TERMINAL_METHODS).find(
      (candidate) => candidate.name === 'terminal.create'
    )
    if (!method) {
      throw new Error('terminal.create method missing')
    }

    await method.handler(
      {
        worktree: 'id:worktree-1',
        startupAgent: 'trae',
        agentArgs: 'exec --json -',
        launchPreferences: { model: 'gpt-5.6-sol', effort: 'xhigh', backendVariant: 'max' }
      },
      {
        runtime: { createTerminal, dedupeTerminalCreate }
      } as unknown as RpcContext,
      vi.fn()
    )

    expect(createTerminal).toHaveBeenCalledWith(
      'id:worktree-1',
      expect.objectContaining({
        startupAgent: 'trae',
        agentArgs: 'exec --json -',
        launchPreferences: { model: 'gpt-5.6-sol', effort: 'xhigh', backendVariant: 'max' }
      })
    )
  })
})
