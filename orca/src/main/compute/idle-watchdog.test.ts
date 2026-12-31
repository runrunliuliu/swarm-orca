import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComputeIdleWatchdog } from './idle-watchdog'
import type { ComputeOwnershipRecord } from './compute-ownership'
import type { ComputeGuardrails } from '../../shared/compute-types'

const cleanups: string[] = []
const NOW = Date.parse('2026-06-01T12:00:00.000Z')

function makeAuditPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'compute-watchdog-'))
  cleanups.push(dir)
  return join(dir, 'audit.log')
}

function record(overrides: Partial<ComputeOwnershipRecord> = {}): ComputeOwnershipRecord {
  return {
    sessionId: 'fake:s1',
    provider: 'fake',
    providerSessionId: 's1',
    state: 'running',
    createdAt: new Date(NOW - 2 * 60 * 60_000).toISOString(),
    lastActivityAt: new Date(NOW - 2 * 60 * 60_000).toISOString(),
    released: false,
    ...overrides
  }
}

function makeWatchdog(options: {
  records?: ComputeOwnershipRecord[]
  guardrails?: ComputeGuardrails
  jobs?: unknown
  jobError?: Error
  downError?: Error
  auditPath: string
}) {
  const down = vi.fn(async () => {
    if (options.downError) {
      throw options.downError
    }
    return { released: true }
  })
  const job = vi.fn(async () => {
    if (options.jobError) {
      throw options.jobError
    }
    return options.jobs ?? []
  })
  const watchdog = new ComputeIdleWatchdog({
    service: {
      ownership: () => options.records ?? [],
      getGuardrails: () => options.guardrails,
      job,
      down
    },
    now: () => NOW,
    auditPath: options.auditPath
  })
  return { watchdog, down, job }
}

function auditLines(path: string): Record<string, unknown>[] {
  return readFileSync(path, 'utf-8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

afterEach(() => {
  for (const dir of cleanups.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ComputeIdleWatchdog', () => {
  it('does nothing when autoStopIdleMinutes is unset', async () => {
    const auditPath = makeAuditPath()
    const { watchdog, down } = makeWatchdog({
      records: [record()],
      guardrails: {},
      auditPath
    })
    const result = await watchdog.tick()
    expect(result.stopped).toEqual([])
    expect(down).not.toHaveBeenCalled()
  })

  it('stops an idle session with no active jobs and writes an audit entry', async () => {
    const auditPath = makeAuditPath()
    const { watchdog, down, job } = makeWatchdog({
      records: [record()],
      guardrails: { autoStopIdleMinutes: 30 },
      jobs: [],
      auditPath
    })
    const result = await watchdog.tick()
    expect(result.stopped).toEqual(['fake:s1'])
    expect(job).toHaveBeenCalledWith({
      provider: 'fake',
      op: 'list',
      providerSessionId: 's1'
    })
    expect(down).toHaveBeenCalledWith({ provider: 'fake', providerSessionId: 's1' })
    const lines = auditLines(auditPath)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ action: 'idle_stop', sessionId: 'fake:s1' })
  })

  it('keeps a session with a running job alive', async () => {
    const auditPath = makeAuditPath()
    const { watchdog, down } = makeWatchdog({
      records: [record()],
      guardrails: { autoStopIdleMinutes: 30 },
      jobs: [{ id: 'j1', status: 'running' }],
      auditPath
    })
    const result = await watchdog.tick()
    expect(result.stopped).toEqual([])
    expect(result.skipped).toEqual([{ sessionId: 'fake:s1', reason: 'active_job' }])
    expect(down).not.toHaveBeenCalled()
  })

  it('exempts keepAlive sessions', async () => {
    const auditPath = makeAuditPath()
    const { watchdog, down, job } = makeWatchdog({
      records: [record({ keepAlive: true })],
      guardrails: { autoStopIdleMinutes: 30 },
      auditPath
    })
    const result = await watchdog.tick()
    expect(result.stopped).toEqual([])
    expect(job).not.toHaveBeenCalled()
    expect(down).not.toHaveBeenCalled()
  })

  it('keeps recently active sessions', async () => {
    const auditPath = makeAuditPath()
    const { watchdog, down } = makeWatchdog({
      records: [
        record({
          lastActivityAt: new Date(NOW - 5 * 60_000).toISOString()
        })
      ],
      guardrails: { autoStopIdleMinutes: 30 },
      auditPath
    })
    const result = await watchdog.tick()
    expect(result.stopped).toEqual([])
    expect(down).not.toHaveBeenCalled()
  })

  it('does not stop when the job check itself fails', async () => {
    const auditPath = makeAuditPath()
    const { watchdog, down } = makeWatchdog({
      records: [record()],
      guardrails: { autoStopIdleMinutes: 30 },
      jobError: new Error('provider unreachable'),
      auditPath
    })
    const result = await watchdog.tick()
    expect(result.stopped).toEqual([])
    expect(result.skipped).toEqual([{ sessionId: 'fake:s1', reason: 'job_check_failed' }])
    expect(down).not.toHaveBeenCalled()
  })

  it('records an audit error when down fails', async () => {
    const auditPath = makeAuditPath()
    const { watchdog } = makeWatchdog({
      records: [record()],
      guardrails: { autoStopIdleMinutes: 30 },
      jobs: [],
      downError: new Error('release refused'),
      auditPath
    })
    const result = await watchdog.tick()
    expect(result.errors).toEqual([{ sessionId: 'fake:s1', message: 'release refused' }])
    const lines = auditLines(auditPath)
    expect(lines[0]).toMatchObject({ action: 'idle_stop_error', sessionId: 'fake:s1' })
  })
})
