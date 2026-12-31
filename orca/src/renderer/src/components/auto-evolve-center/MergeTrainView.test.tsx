// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveMergeTrain
} from '../../../../shared/auto-evolve-center-types'
import { MergeTrainView } from './MergeTrainView'

const NOW = 1_700_000_000_000

function snapshot(mergeTrain: AutoEvolveMergeTrain[]): AutoEvolveCenterSnapshot {
  return { runs: [], items: [], policies: [], mergeTrain }
}

function liveTrain(overrides: Partial<AutoEvolveMergeTrain> = {}): AutoEvolveMergeTrain {
  return {
    enabled: true,
    repo: 'id:repo-test',
    targetBranch: 'main',
    state: 'running',
    observedAt: NOW,
    mainSha: 'c'.repeat(40),
    guardrails: {
      integration: 'pr',
      allowMerge: true,
      allowCreatePr: true,
      batchSize: 12,
      maxSpeculativeBatches: 1,
      verifierConcurrency: 4
    },
    metrics: { merged: 3, queue: 2, conflicts: 1 },
    queue: [
      {
        taskKey: 'a'.repeat(64),
        prIndex: 10,
        sourceBranch: 'auto/ten',
        reviewedHead: 'd'.repeat(40),
        baseRef: 'main'
      }
    ],
    isolated: [{ taskKey: 'b'.repeat(64), code: 'merge_conflict', prIndex: 9, conflicts: ['swarm/x.py'] }],
    batches: [
      {
        batchIndex: 0,
        speculative: false,
        baseSha: 'a'.repeat(40),
        tipSha: 'b'.repeat(40),
        candidates: [{ prIndex: 11 }]
      }
    ],
    verifierPool: [{ verifierId: 'verifier-1', healthy: true, inUse: true }],
    ledger: [{ type: 'merge_ok', prIndex: 12, sourceSha: 'e'.repeat(40) }],
    ...overrides
  }
}

afterEach(cleanup)

describe('MergeTrainView', () => {
  it('renders metrics, batches, queue, isolation, guardrails, pool, and ledger', () => {
    render(<MergeTrainView snapshot={snapshot([liveTrain()])} />)
    expect(screen.getByTestId('merge-train-view')).toBeInTheDocument()
    expect(screen.getByTestId('merge-train-isolation-banner')).toHaveTextContent('merge_conflict')
    expect(screen.getByTestId('merge-train-batch')).toHaveTextContent('PR #11')
    expect(screen.getAllByTestId('merge-train-queue-row')[0]).toHaveTextContent('auto/ten')
    expect(screen.getByTestId('merge-train-isolated-row')).toHaveTextContent('swarm/x.py')
    expect(screen.getByTestId('merge-train-guardrails')).toHaveTextContent('pr')
    expect(screen.getByTestId('merge-train-pool')).toHaveTextContent('verifier-1')
    expect(screen.getByTestId('merge-train-ledger')).toHaveTextContent('merge_ok')
    // Historical labelling is explicit; batches are never called live.
    expect(screen.getAllByText(/as of last tick|last tick observation/i).length).toBeGreaterThan(0)
    // Read-only slice: no controlled write actions are rendered.
    expect(screen.queryByText(/pause train/i)).toBeNull()
    expect(screen.queryByText(/remove from queue/i)).toBeNull()
  })

  it('shows an empty state when nothing is visible', () => {
    render(<MergeTrainView snapshot={snapshot([])} />)
    expect(screen.getByTestId('merge-train-empty')).toBeInTheDocument()
  })

  it('renders a scope selector when several repo/branch trains exist', () => {
    render(
      <MergeTrainView
        snapshot={snapshot([
          liveTrain(),
          liveTrain({ repo: 'id:other', targetBranch: 'release' })
        ])}
      />
    )
    expect(screen.getByRole('combobox')).toBeInTheDocument()
  })

  it('surfaces a disabled-but-queued train instead of hiding it', () => {
    render(
      <MergeTrainView
        snapshot={snapshot([
          liveTrain({ enabled: false, state: 'disabled', batches: [], verifierPool: [] })
        ])}
      />
    )
    expect(screen.getByTestId('merge-train-view')).toBeInTheDocument()
    expect(screen.getAllByTestId('merge-train-queue-row').length).toBe(1)
  })

  it('renders in-flight batches as live', () => {
    render(
      <MergeTrainView
        snapshot={snapshot([
          liveTrain({
            phase: 'verifying',
            batches: [],
            inFlightBatches: [{ batchIndex: 0, candidates: [{ prIndex: 77 }] }]
          })
        ])}
      />
    )
    expect(screen.getByTestId('merge-train-batch')).toHaveTextContent('PR #77')
    expect(screen.getAllByText('live').length).toBeGreaterThan(0)
  })

  it('renders and dispatches only server-allowed operations', () => {
    const onOperation = vi.fn()
    render(
      <MergeTrainView
        snapshot={snapshot([
          liveTrain({ operations: ['reconcile', 'pause', 'remove', 'rerun'] })
        ])}
        onOperation={onOperation}
      />
    )
    fireEvent.click(screen.getByText('Rerun verification'))
    expect(onOperation).toHaveBeenCalledWith(
      'rerun',
      expect.objectContaining({ taskKey: 'b'.repeat(64) })
    )
    // Remove is a two-step inline confirm.
    fireEvent.click(screen.getByText('Remove'))
    expect(onOperation).not.toHaveBeenCalledWith('remove', expect.anything())
    fireEvent.click(screen.getByText('Confirm removal'))
    expect(onOperation).toHaveBeenCalledWith(
      'remove',
      expect.objectContaining({ taskKey: 'a'.repeat(64) })
    )
    fireEvent.click(screen.getByText('Pause train'))
    expect(onOperation).toHaveBeenCalledWith(
      'pause',
      expect.objectContaining({ repo: 'id:repo-test', targetBranch: 'main' })
    )
  })
})
