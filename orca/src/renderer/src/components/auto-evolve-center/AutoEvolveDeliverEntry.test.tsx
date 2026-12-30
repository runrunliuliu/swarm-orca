// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'

type MockWorktree = {
  id: string
  repoId: string
  path: string
  branch: string
  head: string
  isMainWorktree: boolean
  isArchived?: boolean
}

const mocks = vi.hoisted(() => {
  const state: {
    submitTaskWorkbenchDeliver: ReturnType<typeof vi.fn>
    toastError: ReturnType<typeof vi.fn>
    worktree: MockWorktree | null
    mainWorktree: MockWorktree
    repo: { id: string; displayName: string }
  } = {
    submitTaskWorkbenchDeliver: vi.fn(),
    toastError: vi.fn(),
    worktree: null,
    mainWorktree: {
      id: 'repo-1::/repo/main',
      repoId: 'repo-1',
      path: '/repo/main',
      branch: 'refs/heads/main',
      head: '0000111122223333444455556666777788889999',
      isMainWorktree: true
    },
    repo: {
      id: 'repo-1',
      displayName: 'acme/swarm-orca'
    }
  }
  return state
})

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError }
}))

vi.mock('@/lib/task-workbench/task-workbench-deliver-submit', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  submitTaskWorkbenchDeliver: mocks.submitTaskWorkbenchDeliver
}))

vi.mock('@/lib/task-workbench/task-workbench-deliver-launch', () => ({
  TASK_WORKBENCH_DELIVER_NO_AGENT_NOTICE: { key: 'no-agent', fallback: 'No agent' },
  revealTaskWorkbenchDeliverTab: vi.fn(() => false)
}))

vi.mock('@/hooks/use-task-workbench-deliver-agent-field', () => ({
  useTaskWorkbenchDeliverAgentField: () => ({
    agentField: null,
    refresh: vi.fn(),
    retry: vi.fn(),
    close: vi.fn()
  })
}))

vi.mock('@/components/sidebar/useWorktreeAgentRows', () => ({
  useWorktreeAgentRows: () => []
}))

vi.mock('@/components/dashboard/dashboard-card-context', () => ({
  resolveDashboardCardContext: () => ({
    workspaceStatus: { id: 'idle' },
    review: null
  })
}))

vi.mock('@/store/selectors', () => ({
  useWorktreeById: (id: string | null) => (id && mocks.worktree?.id === id ? mocks.worktree : null),
  useRepoById: (id: string | null) => (id === mocks.repo.id ? mocks.repo : null),
  useAllWorktrees: () =>
    mocks.worktree ? [mocks.mainWorktree, mocks.worktree] : [mocks.mainWorktree]
}))

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: Record<string, unknown>) => unknown) => selector({})
}))

import { revealTaskWorkbenchDeliverTab } from '@/lib/task-workbench/task-workbench-deliver-launch'
import { AutoEvolveDeliverEntry } from './AutoEvolveDeliverEntry'

const REVIEWED_HEAD = 'aaaa111122223333444455556666777788889999'
const DRIFTED_HEAD = 'bbbb222233334444555566667777888899990000'
const WORKTREE_ID = 'repo-1::/work/issue-381'

function makeAcceptedItem(): AutoEvolveItem {
  return {
    id: 'item-381',
    repo: 'repo-1',
    issue: 381,
    title: 'Fix HEAD drift delivery',
    state: 'accepted',
    kind: 'delivery',
    reason: 'accepted',
    head: REVIEWED_HEAD,
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    delivery: {
      taskKey: 'repo-1:381',
      attemptId: 'att-1',
      reviewedHead: REVIEWED_HEAD,
      worktreeId: WORKTREE_ID
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.submitTaskWorkbenchDeliver.mockResolvedValue({ ok: true })
  mocks.worktree = {
    id: WORKTREE_ID,
    repoId: 'repo-1',
    path: '/work/issue-381',
    branch: 'refs/heads/issue-381',
    head: REVIEWED_HEAD,
    isMainWorktree: false
  }
})

afterEach(cleanup)

describe('AutoEvolveDeliverEntry', () => {
  it.each([false, true])(
    'reports a refused delivery only if reveal fails (revealed=%s)',
    async (revealed) => {
      mocks.submitTaskWorkbenchDeliver.mockResolvedValue({
        ok: false,
        reason: 'already-delivering'
      })
      vi.mocked(revealTaskWorkbenchDeliverTab).mockReturnValueOnce(revealed)
      render(<AutoEvolveDeliverEntry item={makeAcceptedItem()} />)
      fireEvent.click(screen.getByTestId('task-workbench-deliver-action'))
      fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))

      await waitFor(() => expect(revealTaskWorkbenchDeliverTab).toHaveBeenCalledWith(WORKTREE_ID))
      expect(mocks.toastError).toHaveBeenCalledTimes(revealed ? 0 : 1)
    }
  )

  it('reports a failed Mentor release and allows retrying the confirmation', async () => {
    mocks.submitTaskWorkbenchDeliver.mockResolvedValue({
      ok: false,
      reason: 'mentor-release-failed'
    })
    render(<AutoEvolveDeliverEntry item={makeAcceptedItem()} />)
    fireEvent.click(screen.getByTestId('task-workbench-deliver-action'))
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeEnabled()
  })

  it('delivers without extra drift confirmation when live HEAD matches reviewedHead', async () => {
    render(<AutoEvolveDeliverEntry item={makeAcceptedItem()} />)

    fireEvent.click(screen.getByTestId('task-workbench-deliver-action'))
    expect(screen.queryByTestId('task-workbench-deliver-head-drift')).toBeNull()

    const submit = screen.getByTestId('task-workbench-deliver-submit')
    expect(submit).toBeEnabled()
    fireEvent.click(submit)

    await waitFor(() => {
      expect(mocks.submitTaskWorkbenchDeliver).toHaveBeenCalledTimes(1)
    })
    const arg = mocks.submitTaskWorkbenchDeliver.mock.calls[0][0]
    expect(arg.deliveryReceipt).toEqual({
      taskKey: 'repo-1:381',
      attemptId: 'att-1',
      reviewedHead: REVIEWED_HEAD
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('requires explicit HEAD-drift confirmation when live HEAD moved and passes liveHead with original reviewedHead', async () => {
    mocks.worktree = { ...mocks.worktree!, head: DRIFTED_HEAD }
    render(<AutoEvolveDeliverEntry item={makeAcceptedItem()} />)

    fireEvent.click(screen.getByTestId('task-workbench-deliver-action'))

    const driftBox = screen.getByTestId('task-workbench-deliver-head-drift')
    expect(driftBox).toHaveTextContent(REVIEWED_HEAD.slice(0, 8))
    expect(driftBox).toHaveTextContent(DRIFTED_HEAD.slice(0, 8))
    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeDisabled()

    fireEvent.click(screen.getByTestId('task-workbench-deliver-head-drift-confirm'))
    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeEnabled()
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))

    await waitFor(() => {
      expect(mocks.submitTaskWorkbenchDeliver).toHaveBeenCalledTimes(1)
    })
    const arg = mocks.submitTaskWorkbenchDeliver.mock.calls[0][0]
    expect(arg.deliveryReceipt).toEqual({
      taskKey: 'repo-1:381',
      attemptId: 'att-1',
      reviewedHead: REVIEWED_HEAD,
      liveHead: DRIFTED_HEAD
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('shows the queue stage badge instead of a second launch while the queue owns the request', () => {
    const item = makeAcceptedItem()
    item.deliveryQueue = { requestKey: 'req-1', stage: 'running', bucket: 'executing' }
    render(<AutoEvolveDeliverEntry item={item} />)

    expect(screen.getByTestId('delivery-queue-active-badge')).toHaveTextContent('Delivering')
    expect(screen.queryByTestId('task-workbench-deliver-action')).toBeNull()
  })

  it('still refuses delivery when live HEAD is empty', () => {
    mocks.worktree = { ...mocks.worktree!, head: '' }
    render(<AutoEvolveDeliverEntry item={makeAcceptedItem()} />)

    fireEvent.click(screen.getByTestId('task-workbench-deliver-action'))
    expect(screen.queryByTestId('task-workbench-deliver-head-drift')).toBeNull()
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))

    expect(mocks.submitTaskWorkbenchDeliver).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
  })
})
