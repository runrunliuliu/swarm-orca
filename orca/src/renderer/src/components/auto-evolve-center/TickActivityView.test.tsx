// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveTickLog
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { TickActivityView } from './TickActivityView'

const NOW = Date.now()

function makeModel(
  snapshot: AutoEvolveCenterSnapshot,
  tickLog: AutoEvolveTickLog | null = null
): AutoEvolveCenterModel {
  return {
    available: true,
    status: 'ready',
    snapshot,
    error: null,
    now: NOW,
    pending: new Set<string>(),
    refresh: vi.fn(async () => {}),
    pause: vi.fn(async () => true),
    decide: vi.fn(async () => true),
    review: vi.fn(async () => true),
    revoke: vi.fn(async () => true),
    saveGoals: vi.fn(async () => true),
    resumePool: vi.fn(async () => true),
    rebindRuntime: vi.fn(async () => true),
    loadTickLog: vi.fn(async () => tickLog)
  }
}

afterEach(cleanup)

describe('TickActivityView', () => {
  it('renders recent ticks, filters paused/failed, and expands JSON details', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      ticks: [
        {
          id: 't1',
          repo: 'id:repo-1',
          project: 'example/project',
          at: NOW - 30_000,
          mode: 'execute',
          action: 'paused',
          kind: 'tick',
          reason: 'pool_cooldown',
          issue: 365,
          poolId: 'pool-a',
          reconcileSummary: '1 settled',
          detail: { action: 'paused', reason: 'pool_cooldown', planStatus: 'blocked' }
        },
        {
          id: 't2',
          repo: 'id:repo-1',
          project: 'example/project',
          at: NOW - 60_000,
          mode: 'execute',
          action: 'launched',
          kind: 'tick',
          reason: 'Running',
          issue: 364,
          poolId: 'pool-b',
          detail: { action: 'launched', issue: 364 }
        }
      ]
    }
    const tickLog: AutoEvolveTickLog = {
      configured: true,
      available: true,
      truncated: false,
      updatedAt: NOW - 10_000,
      error: null,
      entries: [
        {
          lineNumber: 1,
          raw: '{"mode":"execute","result":{"action":"paused","reason":"pool_cooldown"}}',
          parsed: { mode: 'execute', result: { action: 'paused', reason: 'pool_cooldown' } }
        }
      ]
    }
    const model = makeModel(snapshot, tickLog)
    render(<TickActivityView model={model} snapshot={snapshot} />)

    expect(screen.getByTestId('tick-event-paused')).toBeInTheDocument()
    expect(screen.getByTestId('tick-event-launched')).toBeInTheDocument()
    expect(screen.getByText('#365')).toBeInTheDocument()
    expect(screen.getByText('1 settled')).toBeInTheDocument()

    // Expand JSON detail on first tick
    fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0])
    expect(screen.getByText(/"planStatus": "blocked"/)).toBeInTheDocument()

    // Filter to Paused & failed only
    fireEvent.click(screen.getByRole('button', { name: 'Paused & failed' }))
    expect(screen.getByTestId('tick-event-paused')).toBeInTheDocument()
    expect(screen.queryByTestId('tick-event-launched')).not.toBeInTheDocument()

    // Tick log tail loads and formats JSON line on click
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'JSON' })).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }))
    expect(screen.getByText(/"mode": "execute"/)).toBeInTheDocument()
  })

  it('requires explicit confirmation to resume an admitted pool stop and hides resume for non-admitted pools', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      stops: [
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'pool',
          target: 'pool-admitted',
          code: 'pool_cooldown',
          reason: 'cooldown active',
          triggeredAt: NOW - 120_000,
          poolAdmitted: true,
          poolObservedAt: NOW - 5_000
        },
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'pool',
          target: 'pool-blocked',
          code: 'window_below_reserve',
          reason: '5h window low',
          triggeredAt: NOW - 120_000,
          poolAdmitted: false
        }
      ],
      ticks: []
    }
    const model = makeModel(snapshot, {
      configured: false,
      available: false,
      truncated: false,
      entries: []
    })
    render(<TickActivityView model={model} snapshot={snapshot} />)

    // Only the admitted pool stop gets a Resume pool button
    const resumeButtons = screen.getAllByRole('button', { name: 'Resume pool' })
    expect(resumeButtons).toHaveLength(1)
    expect(model.resumePool).not.toHaveBeenCalled()

    // Clicking Resume pool opens confirmation rather than mutating immediately
    fireEvent.click(resumeButtons[0])
    expect(model.resumePool).not.toHaveBeenCalled()

    const reasonInput = screen.getByLabelText('Resume reason')
    fireEvent.change(reasonInput, { target: { value: 'Quota recovered after window reset' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm resume' }))

    await waitFor(() => {
      expect(model.resumePool).toHaveBeenCalledWith(
        'id:repo-1',
        'pool-admitted',
        'Quota recovered after window reset'
      )
    })
  })

  it('requires explicit confirmation before rebinding current runtime on restart stop', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      stops: [
        {
          repo: 'id:repo-1',
          project: 'owner/repo',
          code: 'config_mismatch',
          scope: 'global',
          target: '',
          reason: 'runtime differs from authorization',
          triggeredAt: 1_700_000_000_000,
          rebindable: true
        }
      ],
      ticks: []
    }
    const model = makeModel(snapshot, {
      configured: false,
      available: false,
      truncated: false,
      entries: []
    })
    render(<TickActivityView model={model} snapshot={snapshot} />)

    expect(
      screen.getByText('Orca restarted — rebind active authorization to the current runtime')
    ).toBeInTheDocument()
    const rebindButton = screen.getByRole('button', { name: 'Rebind current runtime' })
    expect(model.rebindRuntime).not.toHaveBeenCalled()

    fireEvent.click(rebindButton)
    expect(model.rebindRuntime).not.toHaveBeenCalled()

    const reasonInput = screen.getByLabelText('Rebind reason')
    fireEvent.change(reasonInput, { target: { value: 'Client upgraded and restarted' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rebind' }))

    await waitFor(() => {
      expect(model.rebindRuntime).toHaveBeenCalledWith(
        'id:repo-1',
        'Client upgraded and restarted'
      )
    })
  })

  it('renders autonomous decision records distinguishing plan recommendation from launch, filters by project/time, and jumps to tick evidence', () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      ticks: [
        {
          id: 'tick-101',
          repo: 'id:repo-1',
          project: 'acme/alpha',
          at: NOW - 10_000,
          mode: 'execute',
          action: 'launched',
          kind: 'tick',
          reason: 'launched',
          issue: 101,
          detail: { action: 'launched', issue: 101 }
        }
      ],
      decisionRecords: [
        {
          id: 'rec-plan-101',
          source: 'plan',
          at: NOW - 20_000,
          repo: 'id:repo-1',
          project: 'acme/alpha',
          issue: 101,
          title: 'Add metrics',
          action: 'plan_recommended',
          reasonCode: 'highest_priority_fifo_with_admitted_agent',
          summary: 'Plan recommended #101 (codex / pool-a)',
          evidenceRef: {
            kind: 'plan',
            id: 'digest-1',
            at: NOW - 20_000,
            snapshotName: 'snapshot-1.json',
            planStatus: 'ready'
          }
        },
        {
          id: 'rec-launch-101',
          source: 'scheduler',
          at: NOW - 10_000,
          repo: 'id:repo-1',
          project: 'acme/alpha',
          issue: 101,
          action: 'launched',
          reasonCode: 'launched',
          summary: 'pool pool-a',
          evidenceRef: {
            kind: 'tick',
            id: 'tick-101',
            at: NOW - 10_000,
            tickEventId: 'tick-101'
          }
        },
        {
          id: 'rec-legacy',
          source: 'plan',
          at: NOW - 3 * 24 * 60 * 60_000,
          repo: 'id:repo-2',
          project: 'acme/beta',
          issue: null,
          action: 'unknown',
          reasonCode: 'summary_only_unknown',
          summary: 'Summary counts only',
          evidenceRef: {
            kind: 'plan',
            id: 'snapshot-old.json',
            at: NOW - 3 * 24 * 60 * 60_000,
            snapshotName: 'snapshot-old.json'
          }
        }
      ]
    }
    const onOpenPlan = vi.fn()
    render(<TickActivityView model={makeModel(snapshot)} snapshot={snapshot} onOpenPlan={onOpenPlan} />)

    expect(screen.getByTestId('decision-record-plan_recommended')).toBeInTheDocument()
    expect(screen.getByTestId('decision-record-launched')).toBeInTheDocument()
    expect(screen.getByText('Unknown (summary only)')).toBeInTheDocument()

    // Jump to tick expands the linked tick JSON detail.
    fireEvent.click(screen.getByRole('button', { name: 'View tick' }))
    expect(screen.getByText(/"issue": 101/)).toBeInTheDocument()

    // View plan callback fires.
    fireEvent.click(screen.getAllByRole('button', { name: 'View plan' })[0])
    expect(onOpenPlan).toHaveBeenCalledWith('id:repo-1')

    // Filter by 1h excludes the 3-day-old legacy record.
    fireEvent.click(screen.getByRole('button', { name: '1h' }))
    expect(screen.queryByTestId('decision-record-unknown')).not.toBeInTheDocument()

    // Filter by project.
    fireEvent.click(
      within(screen.getByTestId('auto-evolve-decision-records')).getByRole('button', {
        name: 'All'
      })
    )
    fireEvent.change(screen.getByLabelText('Filter by project'), { target: { value: 'acme/beta' } })
    expect(screen.getByTestId('decision-record-unknown')).toBeInTheDocument()
    expect(screen.queryByTestId('decision-record-plan_recommended')).not.toBeInTheDocument()
  })
})
