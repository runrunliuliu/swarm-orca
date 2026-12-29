// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveAttentionState,
  AutoEvolveAttentionTarget
} from '../../../../shared/auto-evolve-center-types'
import { AutoEvolveAttentionOverlay } from './AutoEvolveAttentionOverlay'

const openTaskPageMock = vi.fn()

vi.mock('@/store', () => ({
  useAppStore: (selector: (s: { openTaskPage: typeof openTaskPageMock }) => unknown) =>
    selector({ openTaskPage: openTaskPageMock })
}))

const NOW = 1_750_000_000_000

afterEach(() => {
  cleanup()
  openTaskPageMock.mockReset()
})

describe('AutoEvolveAttentionOverlay', () => {
  it('renders active alert, triggers local snooze without mutating deadline, and routes clicks & OS notification navigation', async () => {
    const initialState: AutoEvolveAttentionState = {
      alerts: [
        {
          key: 'decision:dec-1',
          source: 'decision',
          entityId: 'dec-1',
          version: 'v1',
          phase: 'initial',
          kind: 'decision_blocked',
          title: 'Decision needed',
          summary: '#42 · acme/app',
          repo: 'id:repo-1',
          project: 'acme/app',
          issue: 42,
          deadlineAt: NOW + 30 * 60_000,
          snoozedUntil: null,
          target: { view: 'decisions', repo: 'id:repo-1', issue: 42, decisionKey: 'dec-1' },
          firstSeenAt: NOW
        }
      ],
      snoozed: [],
      permissionBlocked: true,
      updatedAt: NOW
    }

    const navigateListeners: ((target: AutoEvolveAttentionTarget) => void)[] = []
    const snoozeAttention = vi.fn(async () => ({
      ...initialState,
      alerts: [],
      snoozed: [{ ...initialState.alerts[0], snoozedUntil: NOW + 15 * 60_000 }]
    }))
    const request = vi.fn(async () => ({ status: 'unconfigured' as const }))

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        autoEvolveCenter: {
          request,
          live: vi.fn(),
          getAttentionState: vi.fn(async () => initialState),
          snoozeAttention,
          dismissAttention: vi.fn(async () => ({ ...initialState, alerts: [] })),
          onAttentionUpdated: vi.fn(() => () => {}),
          onNavigate: vi.fn((cb: (target: AutoEvolveAttentionTarget) => void) => {
            navigateListeners.push(cb)
            return () => {}
          })
        }
      }
    })

    render(<AutoEvolveAttentionOverlay />)

    await waitFor(() => {
      expect(screen.getByTestId('attention-card-decision_blocked')).toBeInTheDocument()
    })
    expect(
      screen.getByText('System notifications are off; in-app alerts and sidebar remain active.')
    ).toBeInTheDocument()

    // Inspect deep-links into Auto Evolve Decisions.
    fireEvent.click(screen.getByRole('button', { name: 'Inspect' }))
    expect(openTaskPageMock).toHaveBeenCalledWith({ autoEvolveView: 'decisions' })

    // OS notification click routes via onNavigate.
    for (const listener of navigateListeners) {
      listener({ view: 'activity', repo: 'id:repo-1' })
    }
    expect(openTaskPageMock).toHaveBeenCalledWith({ autoEvolveView: 'activity' })

    // Snooze calls snoozeAttention (local only) and never calls backend decide/mutate.
    fireEvent.click(screen.getByRole('button', { name: 'Snooze 15m' }))
    await waitFor(() => {
      expect(snoozeAttention).toHaveBeenCalledWith('decision:dec-1', 15 * 60_000)
    })
    expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'decide' }))
    // #690: the overlay never polls `snapshot` itself — freshness comes from
    // the app-resident main-process feed.
    expect(request).not.toHaveBeenCalled()
  })
})
