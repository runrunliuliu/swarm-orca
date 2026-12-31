import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ComputeOwnershipStore, type ComputeOwnershipRecord } from './compute-ownership'
import { assertUpFrontGuardrails } from './guardrails'
import { ComputeServiceError } from '../../shared/compute-types'

const cleanups: string[] = []

function makeStore(): ComputeOwnershipStore {
  const dir = mkdtempSync(join(tmpdir(), 'compute-guardrails-'))
  cleanups.push(dir)
  return new ComputeOwnershipStore(join(dir, 'ownership.json'))
}

function record(sessionId: string, released = false): ComputeOwnershipRecord {
  return {
    sessionId,
    provider: 'fake',
    providerSessionId: sessionId.split(':')[1] ?? sessionId,
    state: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    released
  }
}

afterEach(() => {
  for (const dir of cleanups.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('assertUpFrontGuardrails', () => {
  it('passes when no guardrails are configured', () => {
    const store = makeStore()
    expect(() => assertUpFrontGuardrails(store, {})).not.toThrow()
  })

  it('rejects a tier outside allowedTiers before any provider call', () => {
    const store = makeStore()
    store.setGuardrails({ allowedTiers: ['T4', 'L4'] })
    expect(() => assertUpFrontGuardrails(store, { tier: 'A100' })).toThrowError(
      ComputeServiceError
    )
    try {
      assertUpFrontGuardrails(store, { tier: 'A100' })
      expect.unreachable('expected GUARDRAIL_VIOLATION')
    } catch (error) {
      expect(error).toBeInstanceOf(ComputeServiceError)
      if (error instanceof ComputeServiceError) {
        expect(error.detail.code).toBe('GUARDRAIL_VIOLATION')
      }
    }
    expect(() => assertUpFrontGuardrails(store, { tier: 'T4' })).not.toThrow()
  })

  it('requires a tier when allowedTiers is set', () => {
    const store = makeStore()
    store.setGuardrails({ allowedTiers: ['T4'] })
    expect(() => assertUpFrontGuardrails(store, {})).toThrowError(
      /tier is required/
    )
  })

  it('rejects up when active sessions already reach maxConcurrentSessions', () => {
    const store = makeStore()
    store.setGuardrails({ maxConcurrentSessions: 1 })
    store.upsert(record('fake:a'))
    expect(() => assertUpFrontGuardrails(store, {})).toThrowError(
      /already active/
    )
    store.markReleased('fake:a', '2026-01-01T01:00:00.000Z')
    expect(() => assertUpFrontGuardrails(store, {})).not.toThrow()
  })
})
