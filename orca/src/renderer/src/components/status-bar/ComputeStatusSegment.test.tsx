// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ComputeStatusSegment } from './ComputeStatusSegment'

const PROVIDER = {
  id: 'colab',
  dir: '/providers/colab',
  manifest: { id: 'colab', displayName: 'Colab', transport: 'oneshot', command: ['x'] }
}

function installApi(sessions: unknown[]): void {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the segment only touches window.api.compute.invoke, stubbed here.
  globalThis.window.api = {
    compute: {
      invoke: vi.fn(async (method: string) => {
        if (method === 'providers') {
          return { ok: true, result: { providers: [PROVIDER], problems: [] } }
        }
        if (method === 'list') {
          return { ok: true, result: sessions }
        }
        return { ok: false, error: { code: 'INTERNAL', message: method } }
      })
    }
  } as unknown as Window['api']
}

afterEach(() => {
  cleanup()
  useAppStore.setState({ rightSidebarOpen: false, rightSidebarTab: 'explorer' })
})

describe('ComputeStatusSegment', () => {
  it('shows the live session count and opens the Compute tab on click', async () => {
    installApi([
      {
        id: 'colab:s1',
        provider: 'colab',
        providerSessionId: 's1',
        tier: 'T4',
        state: 'running',
        createdAt: new Date().toISOString()
      },
      {
        id: 'colab:s2',
        provider: 'colab',
        providerSessionId: 's2',
        tier: 'T4',
        state: 'stopped',
        createdAt: new Date().toISOString()
      }
    ])
    render(
      <TooltipProvider>
        <ComputeStatusSegment iconOnly={false} />
      </TooltipProvider>
    )
    const button = await screen.findByTestId('compute-status-segment')
    await waitFor(() => expect(button).toHaveTextContent('1'))

    fireEvent.click(button)
    expect(useAppStore.getState().rightSidebarTab).toBe('compute')
    expect(useAppStore.getState().rightSidebarOpen).toBe(true)
  })

  it('renders nothing when no providers are installed', async () => {
    const invoke = vi.fn(async () => ({
      ok: true,
      result: { providers: [], problems: [] }
    }))
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the segment only touches window.api.compute.invoke, stubbed here.
    globalThis.window.api = {
      compute: { invoke }
    } as unknown as Window['api']
    const { container } = render(
      <TooltipProvider>
        <ComputeStatusSegment iconOnly={false} />
      </TooltipProvider>
    )
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('providers', undefined))
    expect(container.querySelector('[data-testid="compute-status-segment"]')).toBeNull()
  })
})
