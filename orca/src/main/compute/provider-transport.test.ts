import { beforeEach, describe, expect, it, vi } from 'vitest'

const runProcessMock = vi.hoisted(() => vi.fn())
vi.mock('../../shared/child-process/run-process', () => ({ runProcess: runProcessMock }))

import {
  createOneshotTransport,
  createProviderTransport,
  DEFAULT_ONESHOT_TIMEOUT_MS
} from './provider-transport'
import type { ComputeProviderEntry } from './provider-registry'
import type { ComputeProviderManifest } from '../../shared/compute-types'

function entry(manifestOverrides: Partial<ComputeProviderManifest> = {}): ComputeProviderEntry {
  return {
    id: 'fake',
    dir: '/providers/fake',
    manifestPath: '/providers/fake/provider.json',
    manifest: {
      schemaVersion: 1,
      id: 'fake',
      displayName: 'Fake',
      transport: 'oneshot',
      command: ['node', './adapter.mjs'],
      ...manifestOverrides
    }
  }
}

function result(overrides: Record<string, unknown> = {}) {
  return {
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    ...overrides
  }
}

beforeEach(() => {
  runProcessMock.mockReset()
})

describe('createOneshotTransport', () => {
  it('spawns `<command> <action> --json` with params on stdin', async () => {
    runProcessMock.mockResolvedValue(
      result({ stdout: '{"ok":true,"data":{"sessions":[]}}' })
    )
    const transport = createOneshotTransport(entry())
    const response = await transport.call('list', { provider: 'fake', providerOptions: { x: 1 } })
    expect(response).toEqual({ ok: true, data: { sessions: [] } })
    const spec = runProcessMock.mock.calls[0][0]
    expect(spec.program).toBe('node')
    expect(spec.args).toEqual(['./adapter.mjs', 'list', '--json'])
    expect(spec.cwd).toBe('/providers/fake')
    expect(JSON.parse(spec.input)).toEqual({ provider: 'fake', providerOptions: { x: 1 } })
    expect(spec.timeoutMs).toBe(DEFAULT_ONESHOT_TIMEOUT_MS)
  })

  it('maps a provider error envelope through unchanged', async () => {
    runProcessMock.mockResolvedValue(
      result({
        stdout: JSON.stringify({
          ok: false,
          error: { code: 'SERVICE_DISABLED', message: 'enable the API', authRequired: false }
        })
      })
    )
    const transport = createOneshotTransport(entry())
    const response = await transport.call('up', { tier: 'T4' })
    expect(response).toEqual({
      ok: false,
      error: { code: 'SERVICE_DISABLED', message: 'enable the API', authRequired: false }
    })
  })

  it('tolerates progress lines before the JSON envelope', async () => {
    runProcessMock.mockResolvedValue(
      result({ stdout: '[colab] working\n{"ok":true,"data":42}\n' })
    )
    const transport = createOneshotTransport(entry())
    expect(await transport.call('quota', {})).toEqual({ ok: true, data: 42 })
  })

  it('returns UPSTREAM_ERROR with a stderr excerpt when stdout is not an envelope', async () => {
    runProcessMock.mockResolvedValue(
      result({ code: 1, stderr: 'fatal: something broke', stdout: 'not json' })
    )
    const transport = createOneshotTransport(entry())
    const response = await transport.call('doctor', {})
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('UPSTREAM_ERROR')
      expect(response.error.message).toContain('fatal: something broke')
    }
  })

  it('returns TIMEOUT when the child is killed by the deadline', async () => {
    runProcessMock.mockResolvedValue(result({ timedOut: true, signal: 'SIGTERM' }))
    const transport = createOneshotTransport(entry())
    const response = await transport.call('up', {}, { timeoutMs: 5 })
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('TIMEOUT')
    }
  })

  it('returns PROVIDER_UNAVAILABLE when the child cannot be spawned', async () => {
    runProcessMock.mockRejectedValue(new Error('ENOENT'))
    const transport = createOneshotTransport(entry())
    const response = await transport.call('doctor', {})
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('PROVIDER_UNAVAILABLE')
    }
  })

  it('rejects truncated output even when it parses', async () => {
    runProcessMock.mockResolvedValue(
      result({ stdout: '{"ok":true,"data":1}', outputTruncated: true })
    )
    const transport = createOneshotTransport(entry())
    const response = await transport.call('run', { providerSessionId: 's', command: 'x' })
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('OUTPUT_TRUNCATED')
    }
  })

  it('rejects an ok envelope when the provider exited non-zero', async () => {
    runProcessMock.mockResolvedValue(
      result({ code: 1, stderr: 'partial failure', stdout: '{"ok":true,"data":{"released":true}}' })
    )
    const transport = createOneshotTransport(entry())
    const response = await transport.call('down', { providerSessionId: 's' })
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('UPSTREAM_ERROR')
      expect(response.error.message).toContain('exited 1')
    }
  })

  it('absolutizes relative localPath against the caller cwd for sync and pull', async () => {
    runProcessMock.mockResolvedValue(result({ stdout: '{"ok":true,"data":{}}' }))
    const transport = createOneshotTransport(entry())
    await transport.call('sync', { providerSessionId: 's', localPath: 'rel/dir' })
    await transport.call('pull', { providerSessionId: 's', remotePath: '/r', localPath: 'rel/out' })
    await transport.call('run', { providerSessionId: 's', command: 'x', cwd: 'rel' })
    const { resolve } = await import('node:path')
    const syncParams = JSON.parse(runProcessMock.mock.calls[0][0].input)
    const pullParams = JSON.parse(runProcessMock.mock.calls[1][0].input)
    const runParams = JSON.parse(runProcessMock.mock.calls[2][0].input)
    expect(syncParams.localPath).toBe(resolve(process.cwd(), 'rel/dir'))
    expect(pullParams.localPath).toBe(resolve(process.cwd(), 'rel/out'))
    expect(runParams.cwd).toBe('rel')
  })
})

describe('createProviderTransport', () => {
  it('fails closed for stdio-rpc manifests without a serveCommand', async () => {
    const transport = createProviderTransport(entry({ transport: 'stdio-rpc' }))
    expect(transport.kind).toBe('stdio-rpc')
    const response = await transport.call('doctor', {})
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('ACTION_NOT_SUPPORTED')
    }
  })

  it('returns a persistent stdio-rpc transport when serveCommand is declared', async () => {
    const transport = createProviderTransport(
      entry({
        transport: 'stdio-rpc',
        serveCommand: ['node', './adapter.mjs', '--serve'],
        idleShutdownSeconds: 300
      })
    )
    expect(transport.kind).toBe('stdio-rpc')
    // No child is spawned until the first call; dispose is a no-op then.
    await transport.dispose?.()
  })
})
