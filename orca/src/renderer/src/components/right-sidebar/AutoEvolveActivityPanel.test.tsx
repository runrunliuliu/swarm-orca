// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutoEvolveCenterSnapshot } from '../../../../shared/auto-evolve-center-types'
import { AutoEvolveActivityPanel } from './AutoEvolveActivityPanel'

const openTaskPageMock = vi.fn()

vi.mock('@/store', () => ({
  useAppStore: (selector: (s: { openTaskPage: typeof openTaskPageMock }) => unknown) =>
    selector({ openTaskPage: openTaskPageMock })
}))

const NOW = Date.now()

afterEach(() => {
  cleanup()
  openTaskPageMock.mockReset()
})

describe('AutoEvolveActivityPanel', () => {
  it('shows current project/task/phase, distinguishes plan recommendation from launch, stays usable when permission denied, and links to full records', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [
        {
          repo: 'id:repo-1',
          project: 'acme/app',
          startsUsed: 1,
          maxStarts: 5,
          deadlineAt: NOW + 60 * 60_000,
          paused: false
        }
      ],
      stops: [],
      items: [
        {
          id: 'item-1',
          repo: 'id:repo-1',
          project: 'acme/app',
          issue: 395,
          title: 'Global attention bar',
          state: 'Validating',
          kind: 'notification',
          reason: 'development_completed',
          head: 'a'.repeat(40),
          agent: 'codex',
          baselineOk: true,
          authorizationOk: true,
          budgetOk: true
        }
      ],
      policies: [],
      decisionRecords: [
        {
          id: 'r1',
          source: 'plan',
          at: NOW - 30_000,
          repo: 'id:repo-1',
          project: 'acme/app',
          issue: 395,
          action: 'plan_recommended',
          reasonCode: 'highest_priority_fifo_with_admitted_agent',
          evidenceRef: { kind: 'plan', id: 'd1', at: NOW - 30_000, snapshotName: 'snapshot-1.json' }
        },
        {
          id: 'r2',
          source: 'scheduler',
          at: NOW - 15_000,
          repo: 'id:repo-1',
          project: 'acme/app',
          issue: 395,
          action: 'launched',
          reasonCode: 'launched',
          evidenceRef: { kind: 'tick', id: 't1', at: NOW - 15_000, tickEventId: 't1' }
        },
        {
          id: 'r3',
          source: 'plan',
          at: NOW - 10_000,
          repo: 'id:repo-1',
          project: 'acme/app',
          issue: 396,
          action: 'skipped',
          reasonCode: 'excluded_label',
          evidenceRef: { kind: 'plan', id: 'd1', at: NOW - 10_000, snapshotName: 'snapshot-1.json' }
        }
      ]
    }

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        autoEvolveCenter: {
          request: vi.fn(async () => ({ status: 'ok' as const, snapshot })),
          live: vi.fn(),
          subscribeFeed: vi.fn((listener: (message: unknown) => void) => {
            listener({
              version: 1,
              configVersion: 'cfg-1',
              status: 'ok',
              snapshot,
              fetchedAt: NOW,
              error: null,
              stale: false
            })
            return () => {}
          }),
          refreshFeed: vi.fn(async () => {}),
          getAttentionState: vi.fn(async () => ({
            alerts: [],
            snoozed: [],
            permissionBlocked: true,
            updatedAt: NOW
          })),
          onAttentionUpdated: vi.fn(() => () => {})
        }
      }
    })

    render(<AutoEvolveActivityPanel isVisible />)

    await waitFor(() => {
      expect(screen.getByTestId('ae-sidebar-current')).toBeInTheDocument()
    })
    expect(screen.getByText('#395 Global attention bar')).toBeInTheDocument()
    expect(screen.getByText('Validating')).toBeInTheDocument()
    expect(screen.getByText('Plan recommended')).toBeInTheDocument()
    expect(screen.getByText('Launched')).toBeInTheDocument()
    expect(screen.getByText('Skipped')).toBeInTheDocument()
    expect(screen.getByTestId('right-sidebar-permission-notice')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Full records' }))
    expect(openTaskPageMock).toHaveBeenCalledWith({ autoEvolveView: 'activity' })
  })
})
