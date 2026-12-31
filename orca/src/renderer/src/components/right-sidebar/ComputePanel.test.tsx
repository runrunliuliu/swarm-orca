// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ComputeActionParams,
  ComputeInvokeMethod,
  ComputeInvokeResponse
} from '../../../../shared/compute-types'
import { ComputePanel } from './ComputePanel'

const PROVIDER = {
  id: 'colab',
  dir: '/providers/colab',
  manifest: {
    schemaVersion: 1,
    id: 'colab',
    displayName: 'Google Colab GPU',
    version: '0.4.5',
    transport: 'stdio-rpc',
    command: ['node', 'adapter.mjs'],
    capabilities: {
      tiers: [{ id: 'T4', label: 'T4' }],
      storageMode: 'copy',
      supports: { jobs: true, shell: false, portForward: false, quota: true }
    }
  }
}

const SESSION = {
  id: 'colab:orca-colab-s1',
  provider: 'colab',
  providerSessionId: 'orca-colab-s1',
  tier: 'T4',
  state: 'running',
  createdAt: new Date(Date.now() - 65 * 60_000).toISOString(),
  keepAlive: true,
  owner: { worktreeId: 'wt-1', runId: 'run-1' }
}

const JOB = {
  id: 'j1',
  sessionId: SESSION.id,
  provider: 'colab',
  command: 'python train.py',
  status: 'running'
}

type InvokeHandler = (
  method: ComputeInvokeMethod,
  params?: ComputeActionParams
) => ComputeInvokeResponse | Promise<ComputeInvokeResponse>

function installApi(handler: InvokeHandler): ReturnType<typeof vi.fn> {
  const invoke = vi.fn(handler)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the panel only touches window.api.compute.invoke and window.api.shell.openUrl, both stubbed here.
  globalThis.window.api = {
    compute: { invoke },
    shell: { openUrl: vi.fn() }
  } as unknown as Window['api']
  return invoke
}

function ok(result: unknown): ComputeInvokeResponse {
  return { ok: true, result }
}

function fail(code: string, message: string): ComputeInvokeResponse {
  return { ok: false, error: { code, message } }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('ComputePanel', () => {
  it('renders the empty state when no providers are installed', async () => {
    installApi(async (method) => {
      if (method === 'providers') {
        return ok({ providers: [], problems: [] })
      }
      if (method === 'guardrails.get') {
        return ok(null)
      }
      return fail('INTERNAL', `unexpected ${method}`)
    })
    render(<ComputePanel isVisible />)
    expect(await screen.findByTestId('compute-empty')).toBeInTheDocument()
    expect(screen.getByText('No compute providers installed.')).toBeInTheDocument()
  })

  it('shows the sign-in CTA when the provider reports AUTH_REQUIRED', async () => {
    const invoke = installApi(async (method, params) => {
      if (method === 'providers') {
        return ok({ providers: [PROVIDER], problems: [] })
      }
      if (method === 'guardrails.get') {
        return ok(null)
      }
      if (method === 'auth' && params?.action === 'status') {
        return fail('AUTH_REQUIRED', 'not signed in')
      }
      if (method === 'auth' && params?.action === 'login') {
        return ok({ authStatus: 'pending', loginUrl: 'https://accounts.example/login' })
      }
      if (method === 'list') {
        return ok([])
      }
      if (method === 'quota') {
        return fail('UPSTREAM_ERROR', 'quota unavailable')
      }
      return fail('INTERNAL', `unexpected ${method}`)
    })
    render(<ComputePanel isVisible />)
    const signIn = await screen.findByRole('button', { name: 'Sign in' })
    fireEvent.click(signIn)
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('auth', {
        provider: 'colab',
        action: 'login'
      })
    })
    await waitFor(() => {
      expect(window.api.shell.openUrl).toHaveBeenCalledWith('https://accounts.example/login')
    })
  })

  it('lists sessions with owner/keepAlive and stops one via down', async () => {
    const invoke = installApi(async (method) => {
      if (method === 'providers') {
        return ok({ providers: [PROVIDER], problems: [] })
      }
      if (method === 'guardrails.get') {
        return ok({ maxConcurrentSessions: 2 })
      }
      if (method === 'auth') {
        return ok({ authStatus: 'authenticated', account: 'me@example.com' })
      }
      if (method === 'quota') {
        return ok({ unit: 'CCU', remaining: 12, limit: 100, updatedAt: 'now' })
      }
      if (method === 'list') {
        return ok([SESSION])
      }
      if (method === 'down') {
        return ok({ released: true, state: 'stopped' })
      }
      if (method === 'job') {
        return ok([])
      }
      return fail('INTERNAL', `unexpected ${method}`)
    })
    render(<ComputePanel isVisible />)
    expect(await screen.findByText('orca-colab-s1')).toBeInTheDocument()
    expect(screen.getByText('wt-1 · run-1')).toBeInTheDocument()
    expect(screen.getByText('keepAlive')).toBeInTheDocument()
    expect(screen.getByText(/12 CCU \/ 100/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stop session' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('down', {
        provider: 'colab',
        providerSessionId: 'orca-colab-s1'
      })
    })
  })

  it('saves guardrails through guardrails.set', async () => {
    const invoke = installApi(async (method, params) => {
      if (method === 'providers') {
        return ok({ providers: [PROVIDER], problems: [] })
      }
      if (method === 'guardrails.get') {
        return ok({ autoStopIdleMinutes: 30 })
      }
      if (method === 'guardrails.set') {
        return ok(params)
      }
      if (method === 'auth') {
        return ok({ authStatus: 'authenticated' })
      }
      if (method === 'quota') {
        return ok({ unit: 'CCU' })
      }
      if (method === 'list') {
        return ok([])
      }
      return fail('INTERNAL', `unexpected ${method}`)
    })
    render(<ComputePanel isVisible />)
    const idleInput = await screen.findByLabelText(/Idle auto-stop/)
    fireEvent.change(idleInput, { target: { value: '45' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save guardrails' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'guardrails.set',
        expect.objectContaining({ autoStopIdleMinutes: 45 })
      )
    })
    expect(await screen.findByText('Saved.')).toBeInTheDocument()
  })

  it('preserves a CLI-configured budgetLimit when saving guardrails', async () => {
    const invoke = installApi(async (method) => {
      if (method === 'providers') {
        return ok({ providers: [PROVIDER], problems: [] })
      }
      if (method === 'guardrails.get') {
        return ok({
          autoStopIdleMinutes: 30,
          budgetLimit: { unit: 'USD', maxAmount: 5 }
        })
      }
      if (method === 'guardrails.set') {
        return ok({})
      }
      if (method === 'auth') {
        return ok({ authStatus: 'authenticated' })
      }
      if (method === 'quota') {
        return ok({ unit: 'CCU' })
      }
      if (method === 'list') {
        return ok([])
      }
      return fail('INTERNAL', `unexpected ${method}`)
    })
    render(<ComputePanel isVisible />)
    const idleInput = await screen.findByLabelText(/Idle auto-stop/)
    fireEvent.change(idleInput, { target: { value: '45' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save guardrails' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'guardrails.set',
        expect.objectContaining({
          autoStopIdleMinutes: 45,
          budgetLimit: { unit: 'USD', maxAmount: 5 }
        })
      )
    })
  })

  it('keeps unsaved guardrail edits across a poll tick', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let guardrailsCalls = 0
    installApi(async (method) => {
      if (method === 'providers') {
        return ok({ providers: [PROVIDER], problems: [] })
      }
      if (method === 'guardrails.get') {
        guardrailsCalls += 1
        return ok({ autoStopIdleMinutes: guardrailsCalls === 1 ? 30 : 60 })
      }
      if (method === 'guardrails.set') {
        return ok({})
      }
      if (method === 'auth') {
        return ok({ authStatus: 'authenticated' })
      }
      if (method === 'quota') {
        return ok({ unit: 'CCU' })
      }
      if (method === 'list') {
        return ok([])
      }
      return fail('INTERNAL', `unexpected ${method}`)
    })
    render(<ComputePanel isVisible />)
    const idleInput = await screen.findByLabelText(/Idle auto-stop/)
    expect(idleInput).toHaveValue(30)
    fireEvent.change(idleInput, { target: { value: '45' } })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500)
    })
    await waitFor(() => {
      expect(guardrailsCalls).toBeGreaterThanOrEqual(2)
    })
    expect(idleInput).toHaveValue(45)
  })

  it('streams job logs for the selected running job', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let logCalls = 0
    installApi(async (method, params) => {
      if (method === 'providers') {
        return ok({ providers: [PROVIDER], problems: [] })
      }
      if (method === 'guardrails.get') {
        return ok(null)
      }
      if (method === 'auth') {
        return ok({ authStatus: 'authenticated' })
      }
      if (method === 'quota') {
        return ok({ unit: 'CCU' })
      }
      if (method === 'list') {
        return ok([SESSION])
      }
      if (method === 'job' && params?.op === 'list') {
        return ok([JOB])
      }
      if (method === 'job' && params?.op === 'logs') {
        logCalls += 1
        return ok({ logs: logCalls === 1 ? 'epoch 1' : 'epoch 1\nepoch 2' })
      }
      return fail('INTERNAL', `unexpected ${method}`)
    })
    render(<ComputePanel isVisible />)
    fireEvent.click(await screen.findByRole('button', { name: 'Jobs' }))
    fireEvent.click(await screen.findByText('python train.py'))
    expect(await screen.findByText('epoch 1')).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500)
    })
    await waitFor(() => {
      expect(screen.getByText(/epoch 2/)).toBeInTheDocument()
    })
    expect(logCalls).toBeGreaterThanOrEqual(2)
  })
})
