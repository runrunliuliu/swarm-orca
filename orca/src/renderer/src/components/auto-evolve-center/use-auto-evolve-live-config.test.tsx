// @vitest-environment happy-dom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveLiveRequest,
  AutoEvolveLiveResult,
  AutoEvolveLiveSnapshot
} from '../../../../shared/auto-evolve-center-types'
import { useAutoEvolveLiveConfig } from './use-auto-evolve-live-config'

const mocks = vi.hoisted(() => ({
  live: vi.fn<(request: AutoEvolveLiveRequest) => Promise<AutoEvolveLiveResult>>(),
  toastError: vi.fn(),
  toastSuccess: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess }
}))

function snapshot(): AutoEvolveLiveSnapshot {
  return {
    configured: false,
    config: {
      schemaVersion: 1,
      paused: false,
      authorization: {
        repo: 'example/project',
        enabled: false,
        paused: false,
        authorizedAt: null,
        expiresAt: null,
        dailyCap: 2,
        kinds: { failure: true, efficiency: true }
      },
      github: { repo: 'example/project' },
      reviewer: {
        agent: 'codex',
        model: null,
        reasoningEffort: 'high',
        timeoutSeconds: 300,
        rounds: 2,
        maxRevisions: 2,
        command: ['python3', '-B', 'auto_evolve_reviewer_adapter.py']
      },
      efficiency: {
        policy: { version: '1', period: '7d', primaryMetric: 'time', unit: 'minutes', floor: 30 },
        newCosts: {
          development: { value: 30, unit: 'minutes', basis: 'estimate' },
          analysis: { value: 5, unit: 'minutes', basis: 'estimate' },
          review: { value: 10, unit: 'minutes', basis: 'estimate' },
          maintenance: { value: 5, unit: 'minutes', basis: 'estimate' }
        },
        qualityRisk: {
          verificationPlan: [],
          checks: { acceptanceCriteria: true, relatedRegression: true, noQualityDecline: true }
        }
      },
      triage: { labels: ['auto-discovered', 'needs-triage'], requireTriaged: true },
      sources: {
        sessionRoots: { pi: [], codex: [], 'codex-ark': [], trae: [], agy: [], devin: [] },
        discoverSessions: true,
        sessionScope: 'repository',
        allowedRepos: ['example/project']
      }
    },
    meta: {
      authorization: {
        state: 'disabled',
        effective: false,
        remainingDays: 0,
        expiresAt: null,
        authorizedAt: null
      },
      usage: { day: '2026-12-18', used: 0, failure: 0, efficiency: 0, cap: 2, remaining: 2 },
      repo: 'example/project',
      sources: [],
      grossThreshold: 80,
      costsKnown: true,
      formula: 'net = ...',
      hostConfigName: 'auto-evolve-host.json'
    },
    recent: { runs: [], latest: null }
  }
}

function setLive(api: typeof mocks.live | undefined): void {
  Object.defineProperty(window, 'api', {
    value: { autoEvolveCenter: api === undefined ? undefined : { request: vi.fn(), live: api } },
    writable: true,
    configurable: true
  })
}

beforeEach(() => {
  mocks.live.mockReset()
  mocks.live.mockResolvedValue({ status: 'ok', snapshot: snapshot() })
  setLive(mocks.live)
})

afterEach(() => {
  cleanup()
  setLive(undefined)
})

describe('useAutoEvolveLiveConfig', () => {
  it('loads the snapshot only when enabled and reports unconfigured without the bridge', async () => {
    setLive(undefined)
    const { result } = renderHook(() => useAutoEvolveLiveConfig(true))
    await waitFor(() => expect(result.current.status).toBe('unconfigured'))
    expect(mocks.live).not.toHaveBeenCalled()
  })

  it('saves the edited live config through the whitelisted action', async () => {
    const { result } = renderHook(() => useAutoEvolveLiveConfig(true))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const live = result.current.snapshot!.config
    let ok = false
    await act(async () => {
      ok = await result.current.save(live)
    })
    expect(ok).toBe(true)
    expect(mocks.live).toHaveBeenCalledWith({ action: 'save', live })
  })

  it('applies validation and run results from the backend', async () => {
    const { result } = renderHook(() => useAutoEvolveLiveConfig(true))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    mocks.live.mockResolvedValueOnce({
      status: 'ok',
      snapshot: snapshot(),
      validation: {
        ok: false,
        checks: [{ id: 'authorization', status: 'blocked', title: 'Off', detail: '' }],
        blockers: [{ id: 'authorization', status: 'blocked', title: 'Off', detail: '' }],
        warnings: [],
        checkedAt: 1
      }
    })
    await act(async () => {
      await result.current.validate()
    })
    expect(result.current.validation?.ok).toBe(false)
    mocks.live.mockResolvedValueOnce({
      status: 'ok',
      snapshot: snapshot(),
      run: {
        runId: 'r1',
        at: 1,
        mode: 'execute',
        outcome: 'refused',
        targetRepo: 'example/project',
        canCreateIssues: false,
        refusalReasons: ['authorization'],
        agents: [],
        pendingManual: 0,
        receiptUnknown: 0,
        recovered: 0,
        issues: []
      }
    })
    await act(async () => {
      await result.current.run('execute', true)
    })
    expect(mocks.live).toHaveBeenLastCalledWith({
      action: 'run',
      mode: 'execute',
      confirmed: true
    })
    expect(result.current.lastRun?.outcome).toBe('refused')
  })

  it('exposes explicit pause, resume, reset and renew actions', async () => {
    const { result } = renderHook(() => useAutoEvolveLiveConfig(true))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await act(async () => {
      await result.current.pause()
      await result.current.resume()
      await result.current.reset()
      await result.current.renew()
    })
    const actions = mocks.live.mock.calls.map((call) => call[0].action)
    expect(actions).toEqual(expect.arrayContaining(['snapshot', 'pause', 'resume', 'reset', 'renew']))
  })
})
