import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ComputeService, ComputeServiceError } from './compute-service'
import type { ComputeTransport } from './provider-transport'
import type { ComputeAction, ComputeActionParams, ComputeProviderResponse } from '../../shared/compute-types'

const cleanups: string[] = []

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'compute-service-'))
  cleanups.push(dir)
  return dir
}

function installProvider(homeDir: string, id = 'fake'): void {
  const dir = join(homeDir, '.orca', 'compute', 'providers', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'provider.json'),
    JSON.stringify({
      schemaVersion: 1,
      id,
      displayName: 'Fake',
      transport: 'oneshot',
      command: ['node', './adapter.mjs']
    })
  )
  writeFileSync(join(dir, 'adapter.mjs'), '')
}

function fakeTransport(
  handler: (action: ComputeAction, params: ComputeActionParams) => ComputeProviderResponse
): { transport: ComputeTransport; calls: { action: ComputeAction; params: ComputeActionParams }[] } {
  const calls: { action: ComputeAction; params: ComputeActionParams }[] = []
  return {
    calls,
    transport: {
      kind: 'oneshot',
      call: (action, params) => {
        calls.push({ action, params })
        return Promise.resolve(handler(action, params))
      }
    }
  }
}

function ok(data: unknown): ComputeProviderResponse {
  return { ok: true, data }
}

function fail(code: string, message = 'boom'): ComputeProviderResponse {
  return { ok: false, error: { code: code as never, message } }
}

function makeService(
  homeDir: string,
  transport: ComputeTransport,
  options: Record<string, unknown> = {}
): ComputeService {
  return new ComputeService({
    homeDir,
    env: {},
    transportFactory: () => transport,
    now: () => '2026-01-01T00:00:00.000Z',
    ...options
  })
}

afterEach(() => {
  for (const dir of cleanups.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ComputeService', () => {
  it('up records ownership under the unified session id and strips the provider prefix downstream', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport((action) =>
      action === 'down' ? ok({ released: true, state: 'stopped' }) : ok({ providerSessionId: 'orca-fake-1', tier: 'T4', state: 'running' })
    )
    const service = makeService(home, fake.transport)
    const session = await service.up({ tier: 'T4', owner: { runId: 'run_1' } })
    expect(session.id).toBe('fake:orca-fake-1')
    expect(session.providerSessionId).toBe('orca-fake-1')
    const record = service.ownership().find((r) => r.sessionId === 'fake:orca-fake-1')
    expect(record?.released).toBe(false)
    expect(record?.owner?.runId).toBe('run_1')

    await service.down({ providerSessionId: 'fake:orca-fake-1' })
    const downCall = fake.calls.find((c) => c.action === 'down')
    expect(downCall?.params.providerSessionId).toBe('orca-fake-1')
  })

  it('keeps ownership active when down fails so the release is not forgotten', async () => {
    const home = makeHome()
    installProvider(home)
    let downAttempts = 0
    const fake = fakeTransport((action) => {
      if (action === 'down') {
        downAttempts += 1
        return downAttempts === 1 ? fail('UPSTREAM_ERROR') : ok({ released: true })
      }
      return ok({ providerSessionId: 's1', state: 'running' })
    })
    const service = makeService(home, fake.transport)
    await service.up({ tier: 'T4' })
    await expect(service.down({ providerSessionId: 's1' })).rejects.toBeInstanceOf(ComputeServiceError)
    expect(service.ownership()[0].released).toBe(false)
    await service.down({ providerSessionId: 's1' })
    expect(service.ownership()[0].released).toBe(true)
  })

  it('enforces maxConcurrentSessions inside the serialized mutation path', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport(() =>
      ok({ providerSessionId: `s${Math.random()}`, state: 'running' })
    )
    const service = makeService(home, fake.transport)
    service.setGuardrails({ maxConcurrentSessions: 1 })
    await service.up({ tier: 'T4' })
    await expect(service.up({ tier: 'T4' })).rejects.toMatchObject({
      detail: { code: 'GUARDRAIL_VIOLATION' }
    })
  })

  it('rejects tiers outside allowedTiers and enforces budgetLimit as a cumulative spend cap', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport((action) => {
      if (action === 'quota') {
        return ok({ unit: 'CCU', used: 10, remaining: 5, updatedAt: '2026-01-01T00:00:00.000Z' })
      }
      return ok({ providerSessionId: 's1' })
    })
    const service = makeService(home, fake.transport)
    service.setGuardrails({ allowedTiers: ['L4'], budgetLimit: { unit: 'CCU', maxAmount: 10 } })
    // used 10 >= cap 10: budget violation fires before the tier check.
    await expect(service.up({ tier: 'T4' })).rejects.toMatchObject({
      detail: { code: 'GUARDRAIL_VIOLATION' }
    })
    await expect(service.up({ tier: 'L4' })).rejects.toMatchObject({
      detail: { code: 'GUARDRAIL_VIOLATION' }
    })
    service.setGuardrails({ allowedTiers: ['L4'], budgetLimit: { unit: 'CCU', maxAmount: 20 } })
    const session = await service.up({ tier: 'L4' })
    expect(session.providerSessionId).toBe('s1')
  })

  it('fails closed when the provider cannot report numeric used/remaining for a budget cap', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport((action) =>
      action === 'quota' ? ok({ unit: 'CCU', remaining: 5, updatedAt: 't' }) : ok({ providerSessionId: 's1' })
    )
    const service = makeService(home, fake.transport)
    service.setGuardrails({ budgetLimit: { unit: 'CCU', maxAmount: 10 } })
    await expect(service.up({ tier: 'T4' })).rejects.toMatchObject({
      detail: { code: 'GUARDRAIL_VIOLATION' }
    })
  })

  it('enforces maxConcurrentSessions across separate service instances sharing one store', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport(() => ok({ providerSessionId: `s${Math.random()}`, state: 'running' }))
    const first = makeService(home, fake.transport)
    const second = makeService(home, fake.transport)
    first.setGuardrails({ maxConcurrentSessions: 1 })
    await first.up({ tier: 'T4' })
    await expect(second.up({ tier: 'T4' })).rejects.toMatchObject({
      detail: { code: 'GUARDRAIL_VIOLATION' }
    })
    // The rejected second instance must not leave a pending reservation behind.
    expect(second.ownership().filter((r) => r.providerSessionId.startsWith('pending-'))).toEqual([])
  })

  it('removes the pending reservation when reconciliation proves up allocated nothing', async () => {
    const home = makeHome()
    installProvider(home)
    let failUp = true
    const fake = fakeTransport((action) => {
      if (action === 'list') {
        return ok([])
      }
      return action === 'up' && failUp
        ? fail('UPSTREAM_ERROR', 'upstream exploded')
        : ok({ providerSessionId: 's1', state: 'running' })
    })
    const service = makeService(home, fake.transport)
    service.setGuardrails({ maxConcurrentSessions: 1 })
    await expect(service.up({ tier: 'T4' })).rejects.toMatchObject({
      detail: { code: 'UPSTREAM_ERROR' }
    })
    expect(service.ownership()).toEqual([])
    failUp = false
    await service.up({ tier: 'T4' })
    expect(service.ownership()).toHaveLength(1)
  })

  it('rejects an up response that only carries an id, not the session name', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport((action) =>
      action === 'list' ? ok([]) : ok({ id: 'internal-1', state: 'running' })
    )
    const service = makeService(home, fake.transport)
    await expect(service.up({ tier: 'T4' })).rejects.toMatchObject({
      detail: { code: 'INVALID_RESPONSE' }
    })
    expect(service.ownership()).toEqual([])
  })

  it('frees the pending slot for definite pre-allocation failures like AUTH_REQUIRED', async () => {
    const home = makeHome()
    installProvider(home)
    let failUp = true
    const fake = fakeTransport((action) => {
      if (action === 'list') {
        return ok([])
      }
      return action === 'up' && failUp
        ? fail('AUTH_REQUIRED', 'login required')
        : ok({ providerSessionId: 's1', state: 'running' })
    })
    const service = makeService(home, fake.transport)
    service.setGuardrails({ maxConcurrentSessions: 1 })
    await expect(service.up({ tier: 'T4' })).rejects.toMatchObject({
      detail: { code: 'AUTH_REQUIRED' }
    })
    expect(service.ownership()).toEqual([])
    failUp = false
    await service.up({ tier: 'T4' })
    expect(service.ownership()).toHaveLength(1)
  })

  it('keeps the pending slot when an uncertain up failure cannot be reconciled', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport((action) => {
      if (action === 'list') {
        return fail('UPSTREAM_ERROR', 'list unreachable')
      }
      if (action === 'up') {
        return fail('TIMEOUT', 'up timed out')
      }
      return ok({})
    })
    const service = makeService(home, fake.transport)
    service.setGuardrails({ maxConcurrentSessions: 1 })
    await expect(service.up({ tier: 'T4' })).rejects.toMatchObject({
      detail: { code: 'TIMEOUT' }
    })
    const pending = service.ownership().filter((r) => r.providerSessionId.startsWith('pending-'))
    expect(pending).toHaveLength(1)
    // The retained slot still counts against the cap: no second allocation.
    await expect(service.up({ tier: 'T4' })).rejects.toMatchObject({
      detail: { code: 'GUARDRAIL_VIOLATION' }
    })
  })

  it('adopts the single new remote session found while reconciling an uncertain up failure', async () => {
    const home = makeHome()
    installProvider(home)
    let listCalls = 0
    const fake = fakeTransport((action) => {
      if (action === 'list') {
        listCalls += 1
        return ok(listCalls === 1 ? [] : [{ providerSessionId: 'ghost-1', state: 'running' }])
      }
      if (action === 'up') {
        return fail('INVALID_RESPONSE', 'bad envelope')
      }
      return ok({})
    })
    const service = makeService(home, fake.transport)
    await expect(service.up({ tier: 'T4' })).rejects.toMatchObject({
      detail: { code: 'INVALID_RESPONSE' }
    })
    const records = service.ownership()
    expect(records).toHaveLength(1)
    expect(records[0].sessionId).toBe('fake:ghost-1')
    expect(records[0].providerSessionId).toBe('ghost-1')
    expect(records[0].released).toBe(false)
  })

  it('fails closed on ownership.json records with wrong-typed fields', async () => {
    const home = makeHome()
    installProvider(home)
    const service = makeService(home, fakeTransport(() => ok({})).transport)
    const file = join(home, '.orca', 'compute', 'ownership.json')
    const base = {
      sessionId: 'fake:s1',
      provider: 'fake',
      providerSessionId: 's1',
      state: 'running',
      createdAt: 't',
      released: false
    }
    for (const patch of [
      { released: 'false' },
      { keepAlive: 'yes' },
      { tier: 3 },
      { owner: { runId: 42 } },
      { lastActivityAt: {} }
    ]) {
      writeFileSync(
        file,
        JSON.stringify({ version: 1, sessions: { 'fake:s1': { ...base, ...patch } } })
      )
      expect(() => service.ownership()).toThrow(/malformed session record/)
    }
  })

  it('fails closed on ownership.json guardrails with wrong-typed fields', async () => {
    const home = makeHome()
    installProvider(home)
    const service = makeService(home, fakeTransport(() => ok({})).transport)
    const file = join(home, '.orca', 'compute', 'ownership.json')
    for (const guardrails of [
      { maxConcurrentSessions: '1' },
      { maxConcurrentSessions: 1.5 },
      { allowedTiers: 'T4' },
      { allowedTiers: [] },
      { allowedTiers: [3] },
      { autoStopIdleMinutes: -1 },
      { budgetLimit: { unit: 'CCU', maxAmount: -5 } },
      { budgetLimit: { unit: 3, maxAmount: 1 } },
      { budgetLimit: 'CCU' }
    ]) {
      writeFileSync(
        file,
        JSON.stringify({ version: 1, sessions: {}, guardrails })
      )
      expect(() => service.ownership()).toThrow(/malformed guardrails/)
    }
  })

  it('fails closed on a corrupt ownership.json instead of dropping active sessions', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport(() => ok({ providerSessionId: 's1' }))
    const service = makeService(home, fake.transport)
    const dir = join(home, '.orca', 'compute')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ownership.json'), '{not json')
    expect(() => service.ownership()).toThrow(/corrupt|cannot parse/i)
    await expect(service.up({ tier: 'T4' })).rejects.toThrow(/corrupt|cannot parse/i)
  })

  it('list merges ownership and reports PROVIDER_NOT_FOUND for unknown providers', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport((action) =>
      action === 'up'
        ? ok({ providerSessionId: 's1', state: 'running' })
        : ok([{ name: 's1', state: 'running' }, { providerSessionId: 's2', state: 'stopped' }])
    )
    const service = makeService(home, fake.transport)
    await service.up({ tier: 'T4' })
    const sessions = await service.list({})
    expect(sessions.map((s) => s.id).sort()).toEqual(['fake:s1', 'fake:s2'])
    await expect(service.doctor({ provider: 'nope' })).rejects.toMatchObject({
      detail: { code: 'PROVIDER_NOT_FOUND' }
    })
  })

  it('surfaces provider error envelopes as ComputeServiceError', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport(() =>
      fail('AUTH_REQUIRED', 'run auth login')
    )
    const service = makeService(home, fake.transport)
    await expect(service.doctor({})).rejects.toMatchObject({
      detail: { code: 'AUTH_REQUIRED', message: 'run auth login' }
    })
  })

  it('persists ownership.json and guardrails across service instances', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport(() => ok({ providerSessionId: 's1', state: 'running' }))
    const first = makeService(home, fake.transport)
    first.setGuardrails({ maxConcurrentSessions: 2 })
    await first.up({ tier: 'T4' })
    const path = join(home, '.orca', 'compute', 'ownership.json')
    const persisted = JSON.parse(readFileSync(path, 'utf-8')) as {
      sessions: Record<string, { sessionId: string; released: boolean }>
      guardrails: { maxConcurrentSessions: number }
    }
    expect(persisted.sessions['fake:s1'].released).toBe(false)
    expect(persisted.guardrails.maxConcurrentSessions).toBe(2)
    const second = makeService(home, fake.transport)
    expect(second.getGuardrails()?.maxConcurrentSessions).toBe(2)
    expect(second.ownership()).toHaveLength(1)
  })

  it('refuses to release ownership when down lacks an explicit released confirmation', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport((action) =>
      action === 'down' ? ok({}) : ok({ providerSessionId: 's1', state: 'running' })
    )
    const service = makeService(home, fake.transport)
    await service.up({ tier: 'T4' })
    await expect(service.down({ providerSessionId: 's1' })).rejects.toMatchObject({
      detail: { code: 'INVALID_RESPONSE' }
    })
    expect(service.ownership()[0].released).toBe(false)
  })

  it('treats released:false as a failed release, not a confirmation', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport((action) =>
      action === 'down' ? ok({ released: false, state: 'zombie' }) : ok({ providerSessionId: 's1' })
    )
    const service = makeService(home, fake.transport)
    await service.up({ tier: 'T4' })
    await expect(service.down({ providerSessionId: 's1' })).rejects.toMatchObject({
      detail: { code: 'UPSTREAM_ERROR' }
    })
    expect(service.ownership()[0].released).toBe(false)
  })

  it('rejects up without a tier when allowedTiers is configured', async () => {
    const home = makeHome()
    installProvider(home)
    const fake = fakeTransport(() => ok({ providerSessionId: 's1' }))
    const service = makeService(home, fake.transport)
    service.setGuardrails({ allowedTiers: ['T4'] })
    await expect(service.up({})).rejects.toMatchObject({
      detail: { code: 'GUARDRAIL_VIOLATION' }
    })
  })

  it('requires an explicit provider when several are installed', async () => {
    const home = makeHome()
    installProvider(home, 'aaa')
    installProvider(home, 'bbb')
    const fake = fakeTransport(() => ok({}))
    const service = makeService(home, fake.transport)
    await expect(service.doctor({})).rejects.toMatchObject({
      detail: { code: 'PROVIDER_NOT_FOUND' }
    })
    await expect(service.doctor({ provider: 'aaa' })).resolves.toEqual({})
  })
})
