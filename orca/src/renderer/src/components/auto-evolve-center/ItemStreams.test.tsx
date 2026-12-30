// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { DeliveryStream, NotificationStream, ReviewStream } from './ItemStreams'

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
    saveDelivery: vi.fn(async () => true),
    resumePool: vi.fn(async () => true),
    resumeGlobal: vi.fn(async () => true),
    rebindRuntime: vi.fn(async () => true),
    renewAuthorization: vi.fn(async () => true),
    takeover: vi.fn(async () => true),
    authorizeRetry: vi.fn(async () => true),
    taskReverify: vi.fn(async () => true),
    taskReview: vi.fn(async () => true),
    taskSyncDelivery: vi.fn(async () => true),
    deliveryPromote: vi.fn(async () => true),
    deliveryRetry: vi.fn(async () => true),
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

  it('routes a pending_review task flow through task actions, not attempt review', () => {
    const model = makeModel()
    render(
      <ReviewStream
        model={model}
        items={[
          makeReviewItem({
            id: 'flow-review',
            kind: 'review',
            state: 'Failed',
            reason: 'verification_failed',
            head: 'flowhead123',
            taskFlow: {
              state: 'pending_review',
              headSha: 'flowhead123',
              targetBranch: 'main'
            }
          })
        ]}
      />
    )
    expect(screen.getByText('Pending review')).toBeInTheDocument()
    expect(screen.queryByText('verification_failed')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Accept task' }))
    expect(model.taskReview).toHaveBeenCalledWith('flow-review', 'accepted', 'main')
    expect(model.review).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Send back' }))
    expect(model.taskReview).toHaveBeenCalledWith('flow-review', 'rejected', 'main')
    expect(model.review).not.toHaveBeenCalled()
  })

  it('withholds task review until the flow records a target branch', () => {
    render(
      <ReviewStream
        model={makeModel()}
        items={[
          makeReviewItem({
            id: 'flow-review-missing',
            kind: 'review',
            state: 'Failed',
            head: 'flowhead123',
            taskFlow: { state: 'pending_review', headSha: 'flowhead123' }
          })
        ]}
      />
    )
    expect(screen.queryByRole('button', { name: 'Accept task' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sync delivery' })).not.toBeInTheDocument()
    expect(
      screen.getByText(/Target branch or head not recorded yet/)
    ).toBeInTheDocument()
  })

  it('shows the empty state with no items', () => {
    render(<ReviewStream model={makeModel()} items={[]} />)
    expect(screen.getByText('No deliveries awaiting review.')).toBeInTheDocument()
  })
})

describe('DeliveryStream', () => {
  it('offers sync delivery for a pending_merge task flow', () => {
    const model = makeModel()
    render(
      <DeliveryStream
        model={model}
        items={[
          makeReviewItem({
            id: 'flow-merge',
            kind: 'delivery',
            state: 'Failed',
            head: 'flowhead123',
            taskFlow: {
              state: 'pending_merge',
              headSha: 'flowhead123',
              targetBranch: 'main'
            },
            delivery: {
              taskKey: 'task-1',
              attemptId: 'attempt-1',
              worktreeId: '',
              reviewedHead: 'flowhead123'
            }
          })
        ]}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sync delivery' }))
    expect(model.taskSyncDelivery).toHaveBeenCalledWith('flow-merge', 'main')
  })

  it('renders the queue projection and fires the requestKey-fenced retry', async () => {
    const model = makeModel()
    render(
      <DeliveryStream
        model={model}
        items={[
          makeReviewItem({
            id: 'queue-1',
            kind: 'delivery',
            deliveryQueue: {
              requestKey: 'req-1',
              stage: 'blocked',
              bucket: 'blocked',
              agent: 'claude',
              model: 'opus',
              operations: ['retry'],
              humanNeeded: true,
              attention: 'delivery_model_mismatch',
              claims: 1,
              stageAt: 123_000,
              resolved: { prUrl: 'https://github.com/acme/demo/pull/9' }
            }
          })
        ]}
      />
    )
    const status = screen.getByTestId('delivery-queue-status')
    expect(status).toHaveTextContent('Blocked')
    expect(status).toHaveTextContent('claude:opus')
    expect(status).toHaveTextContent('Needs attention: Model unavailable')
    expect(screen.getByRole('link', { name: 'PR' })).toHaveAttribute(
      'href',
      'https://github.com/acme/demo/pull/9'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await vi.waitFor(() =>
      expect(model.deliveryRetry).toHaveBeenCalledWith('queue-1', 'req-1')
    )
    expect(model.deliveryPromote).not.toHaveBeenCalled()
  })

  it('offers Send now for a queued request and fires the fenced promote', async () => {
    const model = makeModel()
    render(
      <DeliveryStream
        model={model}
        items={[
          makeReviewItem({
            id: 'queue-2',
            kind: 'delivery',
            deliveryQueue: {
              requestKey: 'req-2',
              stage: 'backlog',
              bucket: 'queued',
              operations: ['promote']
            }
          })
        ]}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send now' }))
    await vi.waitFor(() =>
      expect(model.deliveryPromote).toHaveBeenCalledWith('queue-2', 'req-2')
    )
    expect(model.deliveryRetry).not.toHaveBeenCalled()
  })
})

describe('NotificationStream', () => {
  it('renders informational items without actions', () => {
    render(
      <NotificationStream
        model={makeModel()}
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

  it('shows the retry gate reason while the attempt is not eligible', () => {
    render(
      <NotificationStream
        model={makeModel()}
        items={[
          makeReviewItem({
            id: 'n-2',
            kind: 'notification',
            state: 'Failed',
            taskKey: 'task-1',
            retry: {
              attemptId: 'attempt-1',
              eligible: false,
              authorized: false,
              reason: 'process_not_terminated'
            }
          })
        ]}
      />
    )
    expect(
      screen.getByText('Retry blocked: Original process not proven terminated')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('confirms retry authorization against the displayed attempt', async () => {
    const model = makeModel()
    render(
      <NotificationStream
        model={model}
        items={[
          makeReviewItem({
            id: 'n-3',
            kind: 'notification',
            state: 'Failed',
            repo: 'id:repo-1',
            taskKey: 'task-9',
            retry: {
              attemptId: 'attempt-7',
              eligible: true,
              authorized: false,
              reason: null
            }
          })
        ]}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Authorize retry' }))
    const confirm = screen.getByRole('button', { name: 'Confirm retry' })
    expect(confirm).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Retry reason'), {
      target: { value: 'operator reviewed the failure' }
    })
    fireEvent.click(confirm)
    await vi.waitFor(() =>
      expect(model.authorizeRetry).toHaveBeenCalledWith(
        'id:repo-1',
        'task-9',
        'attempt-7',
        'operator reviewed the failure'
      )
    )
  })

  it('marks an already-authorized retry without offering the action again', () => {
    render(
      <NotificationStream
        model={makeModel()}
        items={[
          makeReviewItem({
            id: 'n-4',
            kind: 'notification',
            taskKey: 'task-2',
            retry: {
              attemptId: 'attempt-2',
              eligible: true,
              authorized: true,
              reason: null
            }
          })
        ]}
      />
    )
    expect(
      screen.getByText('Retry authorized — applies to the next generation only.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('renders a task-flow merged Failed attempt as merged, not failed', () => {
    render(
      <NotificationStream
        model={makeModel()}
        items={[
          makeReviewItem({
            id: 'n-merged',
            kind: 'notification',
            state: 'Failed',
            title: 'Recovered fix',
            reason: 'attempt_failed',
            retry: { attemptId: 'attempt-1', eligible: true, authorized: false, reason: null },
            taskFlow: {
              state: 'merged',
              commit: 'abcdef123456',
              prUrl: 'https://github.com/acme/demo/pull/9'
            }
          })
        ]}
      />
    )
    expect(screen.getByText('Merged')).toBeInTheDocument()
    // The historical attempt stays inspectable, but is not the active status.
    expect(screen.getByText(/Historical attempt: Failed/)).toBeInTheDocument()
    expect(screen.queryByText('Failed')).not.toBeInTheDocument()
    expect(screen.getByText('abcdef12')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'PR' })).toHaveAttribute(
      'href',
      'https://github.com/acme/demo/pull/9'
    )
    // A delivered task is history: no retry approval and no recovery actions.
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('offers re-verify and sync for a failed task-flow item, passing the branch', () => {
    const model = makeModel()
    render(
      <NotificationStream
        model={model}
        items={[
          makeReviewItem({
            id: 'flow-1',
            kind: 'notification',
            state: 'Failed',
            taskFlow: {
              state: 'failed',
              reverifyEligible: true,
              headSha: 'abc123',
              targetBranch: 'main'
            }
          })
        ]}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Re-verify' }))
    expect(model.taskReverify).toHaveBeenCalledWith('flow-1')
    fireEvent.click(screen.getByRole('button', { name: 'Sync delivery' }))
    expect(model.taskSyncDelivery).toHaveBeenCalledWith('flow-1', 'main')
  })

})
