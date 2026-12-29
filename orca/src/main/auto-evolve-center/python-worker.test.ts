import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AutoEvolveCenterPythonWorker,
  AutoEvolveCenterWorkerExitError,
  isAutoEvolveCenterWorkerUnsupported
} from './python-worker'

const FIXTURES = path.join(__dirname, '__fixtures__')
const SERVE_SCRIPT = path.join(FIXTURES, 'fake-center.py')
const LEGACY_SCRIPT = path.join(FIXTURES, 'fake-center-legacy.py')

const cleanup: string[] = []
const workers: AutoEvolveCenterPythonWorker[] = []

function makeWorker(
  scriptPath: string,
  overrides: { timeoutMs?: number; idleTtlMs?: number } = {}
): AutoEvolveCenterPythonWorker {
  const worker = new AutoEvolveCenterPythonWorker({
    scriptPath,
    env: { ...process.env },
    timeoutMs: overrides.timeoutMs ?? 10_000,
    idleTtlMs: overrides.idleTtlMs ?? 60_000
  })
  workers.push(worker)
  return worker
}

function envelope(request: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    stateDirs: ['/tmp/state'],
    request,
    tickLogPath: null,
    launchFilePath: null,
    hostConfigPath: null,
    runtimeId: null,
    expectedProviderIdentity: null,
    requestId: null,
    trigger: null,
    diagnosticsFile: null,
    ...extra
  }
}

afterEach(async () => {
  for (const worker of workers.splice(0)) {
    worker.dispose()
  }
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('AutoEvolveCenterPythonWorker', () => {
  it('reuses one process across sequential envelopes', async () => {
    const worker = makeWorker(SERVE_SCRIPT)
    const first = await worker.request(envelope({ action: 'snapshot' }))
    const second = await worker.request(envelope({ action: 'goals-index' }))
    expect(first).toMatchObject({
      ok: true,
      result: { echo: { action: 'snapshot' } }
    })
    expect(second).toEqual({ ok: true, result: [] })
    expect(worker.spawns).toBe(1)
  })

  it('respawns after the child crashes mid-request', async () => {
    const worker = makeWorker(SERVE_SCRIPT)
    await expect(worker.request(envelope({ action: 'crash' }))).rejects.toBeInstanceOf(
      AutoEvolveCenterWorkerExitError
    )
    const next = await worker.request(envelope({ action: 'snapshot' }))
    expect(next).toMatchObject({ ok: true })
    expect(worker.spawns).toBe(2)
  })

  it('kills a timed-out child and respawns on the next request', async () => {
    const worker = makeWorker(SERVE_SCRIPT, { timeoutMs: 300 })
    await expect(worker.request(envelope({ action: 'sleep' }))).rejects.toThrow(/timed out/)
    const next = await worker.request(envelope({ action: 'snapshot' }))
    expect(next).toMatchObject({ ok: true })
    expect(worker.spawns).toBe(2)
  })

  it('reports argparse refusal as unsupported for the one-shot fallback', async () => {
    const worker = makeWorker(LEGACY_SCRIPT)
    const failure = await worker.request(envelope({ action: 'snapshot' })).catch((e) => e)
    expect(failure).toBeInstanceOf(AutoEvolveCenterWorkerExitError)
    expect(isAutoEvolveCenterWorkerUnsupported(failure)).toBe(true)
  })

  it('exits the worker on stdin EOF after the idle TTL', async () => {
    const worker = makeWorker(SERVE_SCRIPT, { idleTtlMs: 50 })
    await worker.request(envelope({ action: 'snapshot' }))
    await new Promise((resolve) => setTimeout(resolve, 300))
    await worker.request(envelope({ action: 'snapshot' }))
    expect(worker.spawns).toBe(2)
  })

  it('rejects new requests after dispose and never respawns', async () => {
    const worker = makeWorker(SERVE_SCRIPT)
    await worker.request(envelope({ action: 'snapshot' }))
    worker.dispose()
    await expect(worker.request(envelope({ action: 'snapshot' }))).rejects.toThrow(/disposed/)
    expect(worker.spawns).toBe(1)
  })

  it('writes the diagnostics sidecar named by the envelope', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'center-worker-diag-'))
    cleanup.push(dir)
    const sidecar = path.join(dir, 'req-1.ndjson')
    const worker = makeWorker(SERVE_SCRIPT)
    await worker.request(
      envelope({ action: 'snapshot' }, {
        requestId: 'req-1',
        trigger: 'manual-refresh',
        diagnosticsFile: sidecar
      })
    )
    const records: Record<string, unknown>[] = (await readFile(sidecar, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(records).toEqual([
      expect.objectContaining({
        type: 'auto-evolve-center.python',
        requestId: 'req-1',
        trigger: 'manual-refresh',
        stage: 'total'
      })
    ])
  })
})
