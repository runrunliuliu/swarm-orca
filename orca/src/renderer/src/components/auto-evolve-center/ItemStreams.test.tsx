// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { NotificationStream, ReviewStream } from './ItemStreams'

function makeModel(overrides: Partial<AutoEvolveCenterModel> = {}): AutoEvolveCenterModel {
  return {
    available: true,
    status: 'ready',
    snapshot: null,
    error: null,
    stale: false,
    fetchedAt: null,
    attention: null,
    now: Date.now(),
    pending: new Set<string>(),
    refresh: vi.fn(async () => true),
    pause: vi.fn(async () => true),
    decide: vi.fn(async () => ({ outcomes: {}, applied: [], reported: false })),
    review: vi.fn(async () => true),
    revoke: vi.fn(async () => true),
    saveGoals: vi.fn(async () => true),
    resumePool: vi.fn(async () => true),
    resumeGlobal: vi.fn(async () => true),
    rebindRuntime: vi.fn(async () => true),
    renewAuthorization: vi.fn(async () => true),
    takeover: vi.fn(async () => true),
    loadTickLog: vi.fn(async () => null),
    ...overrides
  }
}

function makeReviewItem(overrides: Partial<AutoEvolveItem> = {}): AutoEvolveItem {
  return {
    id: 'rev-1',
    repo: 'repo-a',
    issue: 7,
    title: 'Delivered change',
    state: 'delivered',
    kind: 'review',
    reason: 'low-risk verified delivery',
    head: 'feedface1234',
    verificationCommand: 'pnpm test',
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    ...overrides
  }
}

afterEach(cleanup)

describe('ReviewStream', () => {
  it('shows the project checklist before review', () => {
    const item = makeReviewItem({
      deliveryHint: {
        restartScope: 'worker',
        restartScopes: ['worker'],
        restartLevel: 'required',
        e2eLevel: 'suggested',
        afterMerge: true,
        targets: ['worker'],
        hint: 'Restart after merge',
        checklist: ['Check worker health'],
        ruleIds: ['worker'],
        offlineOnly: false
      }
    })
    render(<ReviewStream model={makeModel()} items={[item]} />)
    expect(screen.getByText('Check worker health')).toBeInTheDocument()
  })

  it('enables Accept on a verified head even when resume checks fail', () => {
    // Review verdicts bind to the verified head, not to permission to resume:
    // baseline/authorization/budget may all be red and Accept stays live.
    const model = makeModel()
    render(
      <ReviewStream
        model={model}
        items={[makeReviewItem({ baselineOk: false, authorizationOk: false, budgetOk: false })]}
      />
    )
    const accept = screen.getByRole('button', { name: 'Accept' })
    expect(accept).toBeEnabled()
    fireEvent.click(accept)
    expect(model.review).toHaveBeenCalledWith('rev-1', 'accepted')
  })

  it('disables Accept until a verified head exists but keeps Send back available', () => {
    const model = makeModel()
    render(<ReviewStream model={model} items={[makeReviewItem({ head: '' })]} />)
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled()
    const reject = screen.getByRole('button', { name: 'Send back' })
    expect(reject).toBeEnabled()
    fireEvent.click(reject)
    expect(model.review).toHaveBeenCalledWith('rev-1', 'rejected')
  })

  it('locks both verdicts while a review for the same id is in flight', () => {
    const model = makeModel({ pending: new Set(['review:rev-1']) })
    render(<ReviewStream model={model} items={[makeReviewItem()]} />)
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Send back' })).toBeDisabled()
  })

  it('shows the empty state with no items', () => {
    render(<ReviewStream model={makeModel()} items={[]} />)
    expect(screen.getByText('No deliveries awaiting review.')).toBeInTheDocument()
  })
})

describe('NotificationStream', () => {
  it('renders informational items without actions', () => {
    render(
      <NotificationStream
        items={[
          makeReviewItem({
            id: 'n-1',
            kind: 'notification',
            title: 'Quota wait',
            reason: 'waiting for pool capacity'
          })
        ]}
      />
    )
    expect(screen.getByText('Quota wait')).toBeInTheDocument()
    expect(screen.getByText('delivered · waiting for pool capacity')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
