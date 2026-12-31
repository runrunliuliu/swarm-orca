import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  COMPUTE_MCP_TOOLS,
  handleComputeMcpMessage,
  serveComputeMcpStdio
} from './compute-mcp-server'
import { ComputeService } from './compute-service'
import type { ComputeTransport } from './provider-transport'
import type { ComputeAction, ComputeActionParams, ComputeProviderResponse } from '../../shared/compute-types'

const cleanups: string[] = []

function makeService(handler: (action: ComputeAction, params: ComputeActionParams) => ComputeProviderResponse): ComputeService {
  const home = mkdtempSync(join(tmpdir(), 'compute-mcp-'))
  cleanups.push(home)
  const dir = join(home, '.orca', 'compute', 'providers', 'fake')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'provider.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'fake',
      displayName: 'Fake',
      transport: 'oneshot',
      command: ['node', './adapter.mjs']
    })
  )
  writeFileSync(join(dir, 'adapter.mjs'), '')
  const transport: ComputeTransport = {
    kind: 'oneshot',
    call: (action, params) => Promise.resolve(handler(action, params))
  }
  return new ComputeService({ homeDir: home, env: {}, transportFactory: () => transport })
}

const ok = (data: unknown): ComputeProviderResponse => ({ ok: true, data })

afterEach(() => {
  for (const dir of cleanups.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('handleComputeMcpMessage', () => {
  it('answers initialize with protocol version, capabilities and serverInfo', async () => {
    const service = makeService(() => ok({}))
    const response = await handleComputeMcpMessage(
      service,
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { name: 'orca-compute', version: '9.9.9' }
    )
    expect(response).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'orca-compute', version: '9.9.9' }
      }
    })
  })

  it('returns null for notifications and unknown methods get -32601', async () => {
    const service = makeService(() => ok({}))
    expect(
      await handleComputeMcpMessage(service, {
        jsonrpc: '2.0',
        method: 'notifications/initialized'
      })
    ).toBeNull()
    const response = await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      id: 2,
      method: 'bogus/method'
    })
    expect(response).toMatchObject({ error: { code: -32601 } })
  })

  it('lists every compute_* tool', async () => {
    const service = makeService(() => ok({}))
    const response = await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list'
    })
    const tools = (response as { result: { tools: { name: string }[] } }).result.tools
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'compute_doctor',
        'compute_down',
        'compute_job_list',
        'compute_job_logs',
        'compute_job_stop',
        'compute_job_submit',
        'compute_job_wait',
        'compute_list',
        'compute_pull',
        'compute_quota',
        'compute_run',
        'compute_sync',
        'compute_up'
      ].sort()
    )
    expect(COMPUTE_MCP_TOOLS.length).toBe(13)
  })

  it('dispatches tools/call to the service and wraps data as text content', async () => {
    const service = makeService((action) =>
      action === 'quota' ? ok({ unit: 'CCU', remaining: 42, updatedAt: 't' }) : ok({})
    )
    const response = await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'compute_quota', arguments: { provider: 'fake' } }
    })
    const result = (response as { result: { content: { text: string }[] } }).result
    expect(JSON.parse(result.content[0].text)).toMatchObject({ unit: 'CCU', remaining: 42 })
  })

  it('maps provider failures to isError tool results and unknown tools to -32602', async () => {
    const service = makeService(() => ({
      ok: false,
      error: { code: 'AUTH_REQUIRED' as const, message: 'login first' }
    }))
    const failed = await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'compute_doctor', arguments: {} }
    })
    const result = failed as { result: { isError?: boolean; content: { text: string }[] } }
    expect(result.result.isError).toBe(true)
    expect(JSON.parse(result.result.content[0].text)).toMatchObject({ code: 'AUTH_REQUIRED' })

    const unknown = await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'compute_nope', arguments: {} }
    })
    expect(unknown).toMatchObject({ error: { code: -32602 } })
  })

  it('never executes a tools/call that arrives as a notification (no id)', async () => {
    let invoked = 0
    const service = makeService(() => {
      invoked += 1
      return ok({})
    })
    const response = await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'compute_down', arguments: { providerSessionId: 's1' } }
    })
    expect(response).toBeNull()
    expect(invoked).toBe(0)
  })

  it('rejects tools/call missing required arguments before any side effect', async () => {
    let invoked = 0
    const service = makeService(() => {
      invoked += 1
      return ok({})
    })
    const response = await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'compute_run', arguments: { providerSessionId: 's1' } }
    })
    expect(response).toMatchObject({ error: { code: -32602 } })
    expect((response as { error: { message: string } }).error.message).toContain('command')
    expect(invoked).toBe(0)
  })

  it('rejects non-object arguments and wrongly-typed arguments before executing', async () => {
    let invoked = 0
    const service = makeService(() => {
      invoked += 1
      return ok({})
    })
    const nonObject = await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'compute_quota', arguments: 'yes' }
    })
    expect(nonObject).toMatchObject({ error: { code: -32602 } })

    const wrongType = await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'compute_run',
        arguments: { providerSessionId: 's1', command: 'ls', timeoutSec: 'soon' }
      }
    })
    expect(wrongType).toMatchObject({ error: { code: -32602 } })
    expect((wrongType as { error: { message: string } }).error.message).toContain('timeoutSec')

    const badExcludes = await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'compute_sync',
        arguments: { providerSessionId: 's1', localPath: '/w', excludes: '*.env' }
      }
    })
    expect(badExcludes).toMatchObject({ error: { code: -32602 } })
    expect(invoked).toBe(0)
  })

  it('routes job tools through the job op field', async () => {
    const seen: ComputeActionParams[] = []
    const service = makeService((_action, params) => {
      seen.push(params)
      return ok({ jobs: [] })
    })
    await handleComputeMcpMessage(service, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'compute_job_wait',
        arguments: { provider: 'fake', providerSessionId: 's1', jobId: 'j1' }
      }
    })
    expect(seen[0]).toMatchObject({ op: 'wait', jobId: 'j1' })
  })
})

describe('serveComputeMcpStdio', () => {
  it('serves newline-delimited JSON-RPC and survives a malformed line', async () => {
    const service = makeService(() => ok({ ready: true }))
    const input = new PassThrough()
    const output = new PassThrough()
    const chunks: string[] = []
    output.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf-8')))
    const done = serveComputeMcpStdio(service, input, output)
    input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
    input.write('not json at all\n')
    input.write(
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"compute_doctor","arguments":{}}}\n'
    )
    input.end()
    await done
    const responses = chunks
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(responses).toHaveLength(3)
    expect(responses[0]).toMatchObject({ id: 1, result: {} })
    expect(responses[1]).toMatchObject({ id: null, error: { code: -32700 } })
    const call = responses[2] as { result: { content: { text: string }[] } }
    expect(JSON.parse(call.result.content[0].text)).toEqual({ ready: true })
  })
})
