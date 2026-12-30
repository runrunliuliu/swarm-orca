// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterSnapshot
} from '../../../../shared/auto-evolve-center-types'
import { SidebarAutoEvolveAttention } from './SidebarAutoEvolveAttention'
import { CollapsedSidebarAutoEvolveBadge } from './CollapsedSidebarAutoEvolveBadge'
import type { AutoEvolveNavigation } from '@/store/slices/ui/ui-slice-contract-core'
import { navigateToAutoEvolveCenter, returnToAutoEvolveOrigin } from './auto-evolve-navigation'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  openAutoEvolvePage: vi.fn<(navigation: AutoEvolveNavigation) => void>(),
  closeAutoEvolvePage: vi.fn(),
  setActiveView: vi.fn(),
  setActiveWorktree: vi.fn(),
  focusTerminalTabSurface: vi.fn(),
  storeState: {
    activeView: 'terminal',
    autoEvolveNavigation: { returnLocation: undefined },
    previousViewBeforeAutoEvolve: 'terminal' as const,
    activeWorktreeId: 'wt-fix-list-focus',
    activeTabType: 'terminal' as const,
    activeTabId: 'tab-1',
    activeTabIdByWorktree: { 'wt-fix-list-focus': 'tab-1' },
    terminalLayoutsByTabId: { 'tab-1': { activeLeafId: 'leaf-right-split' } },
    browserTabsByWorktree: {},
    activeBrowserTabId: null,
    worktreesByRepo: {
      'repo-swarm': [
        {
          id: 'wt-fix-list-focus',
          displayName: 'fix-list-focus',
          branch: 'fix-list-focus'
        }
      ]
    },
    openAutoEvolvePage: (navigation: AutoEvolveNavigation) => mocks.openAutoEvolvePage(navigation),
    closeAutoEvolvePage: (...args: unknown[]) => mocks.closeAutoEvolvePage(...args),
    setActiveView: (...args: unknown[]) => mocks.setActiveView(...args),
    setActiveWorktree: (...args: unknown[]) => mocks.setActiveWorktree(...args)
  }
}))

vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (state: typeof mocks.storeState) => unknown) => selector(mocks.storeState),
    { getState: () => mocks.storeState }
  )
}))

vi.mock('@/lib/focus-terminal-tab-surface', () => ({
  focusTerminalTabSurface: (...args: unknown[]) => mocks.focusTerminalTabSurface(...args)
}))

const NOW = Date.now()

function makeAttentionSnapshot(): AutoEvolveCenterSnapshot {
  const storageDecision = {
    key: 'storage-split',
    question: '任务状态是否迁入独立存储？Long English explanation for wrapping check.',
    options: ['A', 'B'],
    validUntil: NOW + 38 * 60_000,
    type: 'technical',
    impact: '高影响',
    recommended: 'A',
    comparison: {
      A: { benefit: '独立保存任务状态，重启后可直接核对', cost: '验证兼容性', risk: '低' }
    },
    consequence: '重启后认领状态可能丢失，到期后 3 个任务继续等待。',
    evidence: 'repro.log',
    rollback: '保留旧记录',
    reversibility: '可回滚'
  }
  const permissionDecision = {
    key: 'shared-component-scope',
    question: '允许修改共享组件吗？',
    options: ['Allow', 'Deny'],
    validUntil: NOW + 120 * 60_000,
    type: 'permission',
    impact: '权限',
    recommended: '',
    comparison: {},
    consequence: '2 个任务需要修改共享按钮，等待期间不会扩大写入范围。',
    evidence: 'diff.patch',
    rollback: '',
    reversibility: ''
  }
  return {
    runs: [
      {
        repo: 'id:repo-swarm',
        project: 'swarm-orca',
        startsUsed: 1,
        maxStarts: 5,
        deadlineAt: NOW + 3_600_000,
        paused: false
      }
    ],
    items: [
      {
        id: 'd1',
        repo: 'id:repo-swarm',
        project: 'swarm-orca',
        issue: 272,
        title: 'Lifecycle',
        state: 'blocked',
        kind: 'decision',
        reason: 'blocked',
        head: 'abc',
        baselineOk: true,
        authorizationOk: true,
        budgetOk: true,
        decision: storageDecision
      },
      {
        id: 'd2',
        repo: 'id:repo-swarm',
        project: 'swarm-orca',
        issue: 274,
        title: 'Persistent claim',
        state: 'blocked',
        kind: 'decision',
        reason: 'blocked',
        head: 'abc',
        baselineOk: true,
        authorizationOk: true,
        budgetOk: true,
        decision: storageDecision
      },
      {
        id: 'd3',
        repo: 'id:repo-swarm',
        project: 'swarm-orca',
        issue: 275,
        title: 'Morning report',
        state: 'blocked',
        kind: 'decision',
        reason: 'blocked',
        head: 'abc',
        baselineOk: true,
        authorizationOk: true,
        budgetOk: true,
        decision: storageDecision
      },
      {
        id: 'd4',
        repo: 'id:repo-web',
        project: 'orca-web',
        issue: 401,
        title: 'Shared button 1',
        state: 'blocked',
        kind: 'decision',
        reason: 'blocked',
        head: 'def',
        baselineOk: true,
        authorizationOk: true,
        budgetOk: true,
        decision: permissionDecision
      },
      {
        id: 'd5',
        repo: 'id:repo-web',
        project: 'orca-web',
        issue: 402,
        title: 'Shared button 2',
        state: 'blocked',
        kind: 'decision',
        reason: 'blocked',
        head: 'def',
        baselineOk: true,
        authorizationOk: true,
        budgetOk: true,
        decision: permissionDecision
      },
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `r${index + 1}`,
        repo: 'id:repo-swarm',
        project: 'swarm-orca',
        issue: 600 + index,
        title: `Review ${index + 1}`,
        state: 'pending_review',
        kind: 'review' as const,
        reason: 'review',
        head: 'fff',
        baselineOk: true,
        authorizationOk: true,
        budgetOk: true
      }))
    ],
    policies: []
  }
}

function setCenterApi(snapshot?: AutoEvolveCenterSnapshot): void {
  const subscribeFeed = (listener: (message: AutoEvolveCenterFeedMessage) => void) => {
    if (snapshot) {
      listener({
        version: 1,
        configVersion: 'cfg',
        status: 'ok',
        snapshot,
        stale: false,
        fetchedAt: NOW,
        error: null
      })
    }
    return vi.fn()
  }
  Object.defineProperty(window, 'api', {
    value: { autoEvolveCenter: snapshot ? { request: mocks.request, subscribeFeed } : undefined },
    writable: true,
    configurable: true
  })
}

beforeEach(() => {
  mocks.storeState.activeView = 'terminal'
  mocks.storeState.autoEvolveNavigation = { returnLocation: undefined }
  mocks.request.mockReset()
  mocks.openAutoEvolvePage.mockReset()
  mocks.closeAutoEvolvePage.mockReset()
  mocks.setActiveView.mockReset()
  mocks.setActiveWorktree.mockReset()
  mocks.focusTerminalTabSurface.mockReset()
})

afterEach(() => {
  cleanup()
  setCenterApi(undefined)
})

describe('SidebarAutoEvolveAttention & Quick Decisions Popover', () => {
  it('preserves Tasks as the origin when a second link opens inside the center', () => {
    mocks.storeState.activeView = 'tasks'
    navigateToAutoEvolveCenter({ view: 'goals', goalsRepoId: 'repo-swarm' })
    const first = mocks.openAutoEvolvePage.mock.calls[0][0]
    expect(first).toMatchObject({ goalsRepoId: 'repo-swarm', returnLocation: { view: 'tasks' } })
    mocks.storeState.activeView = 'auto-evolve'
    Object.assign(mocks.storeState.autoEvolveNavigation, first)
    navigateToAutoEvolveCenter({ view: 'reviews' })
    expect(mocks.openAutoEvolvePage.mock.calls[1][0].returnLocation).toBe(first.returnLocation)
  })

  it('hides the entry without a configured feed', () => {
    setCenterApi()
    render(<SidebarAutoEvolveAttention />)
    expect(screen.queryByTestId('sidebar-auto-evolve-attention')).toBeNull()
  })

  it('shows running status, 2 decisions, 5 blocked tasks, nearest 38m deadline, and 6 pending reviews once in the unified card (#710)', async () => {
    setCenterApi(makeAttentionSnapshot())
    render(<SidebarAutoEvolveAttention />)

    const trigger = await screen.findByTestId('sidebar-auto-evolve-decisions-trigger')
    expect(trigger).toHaveTextContent('2 decisions pending')
    expect(trigger).toHaveTextContent('Blocking 5 tasks')
    expect(trigger).toHaveTextContent('38m')
    expect(trigger).toHaveTextContent('6 pending reviews')
    expect(screen.queryByTestId('sidebar-auto-evolve-reviews-link')).toBeNull()
    expect(screen.getAllByText(/6 pending reviews/)).toHaveLength(1)

    // Popover review row navigates to reviews queue without switching worktree.
    fireEvent.click(trigger)
    await screen.findByTestId('auto-evolve-quick-decisions-popover')
    fireEvent.click(screen.getByTestId('auto-evolve-popover-pending-reviews'))
    expect(mocks.openAutoEvolvePage).toHaveBeenCalledWith(
      expect.objectContaining({
        view: 'reviews',
        returnLocation: expect.objectContaining({
          view: 'terminal',
          worktreeId: 'wt-fix-list-focus',
          terminalTabId: 'tab-1',
          terminalLeafId: 'leaf-right-split',
          label: 'fix-list-focus'
        })
      })
    )
    expect(mocks.setActiveWorktree).not.toHaveBeenCalled()
  })

  it('shows review-only count once in the expanded unified card and jumps to reviews via popover (#710)', async () => {
    const snapshot = makeAttentionSnapshot()
    setCenterApi({
      ...snapshot,
      items: snapshot.items.filter((item) => item.kind === 'review'),
      stops: []
    })
    render(<SidebarAutoEvolveAttention />)

    const trigger = await screen.findByTestId('sidebar-auto-evolve-decisions-trigger')
    expect(trigger).toHaveTextContent('6 pending reviews')
    expect(screen.queryByTestId('sidebar-auto-evolve-reviews-link')).toBeNull()
    expect(screen.getAllByText(/6 pending reviews/)).toHaveLength(1)

    fireEvent.click(trigger)
    const popover = await screen.findByTestId('auto-evolve-quick-decisions-popover')
    expect(popover).toHaveTextContent('Auto Evolve needs attention')
    fireEvent.click(screen.getByTestId('auto-evolve-popover-pending-reviews'))
    expect(mocks.openAutoEvolvePage).toHaveBeenCalledWith(
      expect.objectContaining({
        view: 'reviews',
        returnLocation: expect.objectContaining({
          view: 'terminal',
          worktreeId: 'wt-fix-list-focus',
          terminalTabId: 'tab-1',
          terminalLeafId: 'leaf-right-split',
          label: 'fix-list-focus'
        })
      })
    )
    expect(mocks.setActiveWorktree).not.toHaveBeenCalled()
  })

  it('keeps blockers visible while disclosing the original Mentor message and evidence on demand', async () => {
    const snapshot = makeAttentionSnapshot()
    const item = snapshot.items[0]
    const question = `Mentor escalated mentored attempt ${'x'.repeat(80)} on issue #272 at checkpoint milestone. Review\nResume review? More context.`
    if (!item.decision) {
      throw new Error('Expected a decision fixture')
    }
    item.decision = {
      ...item.decision,
      key: 'mentor',
      type: 'mentor_escalate',
      question,
      evidence: 'trace.log'
    }
    item.authorizationOk = false
    item.decisionBlockers = ['Grant expired']
    setCenterApi(snapshot)
    render(<SidebarAutoEvolveAttention />)
    fireEvent.click(await screen.findByTestId('sidebar-auto-evolve-decisions-trigger'))
    const preview = await screen.findByText('Review Resume review? More context.')
    expect(preview.closest('details')).toBeNull()
    expect(screen.getByText(/Grant expired/).closest('details')).toBeNull()
    const details = screen.getByText(question.replace(/\s+/g, ' ')).closest('details')
    expect(details).not.toHaveAttribute('open')
    expect(details).toHaveTextContent('trace.log')
    fireEvent.click(details!.querySelector('summary')!)
    expect(details).toHaveAttribute('open')
    expect(mocks.openAutoEvolvePage).not.toHaveBeenCalled()
  })

  it('opens a strictly read-only popover, restores terminal split focus on close, and deep-links without switching worktree', async () => {
    setCenterApi(makeAttentionSnapshot())
    render(<SidebarAutoEvolveAttention />)

    const trigger = await screen.findByTestId('sidebar-auto-evolve-decisions-trigger')
    fireEvent.click(trigger)

    const popover = await screen.findByTestId('auto-evolve-quick-decisions-popover')
    expect(popover).toHaveTextContent('任务状态是否迁入独立存储？')
    expect(popover).toHaveTextContent('高影响')
    expect(popover).toHaveTextContent('swarm-orca')
    expect(popover).toHaveTextContent('独立保存任务状态')
    // Strictly read-only: no approve/confirm/scope-expansion/snooze controls.
    expect(
      screen.queryByRole('button', { name: /confirm|approve|remind|snooze|稍后提醒/i })
    ).toBeNull()

    // Close via Close button restores the exact captured terminal split pane.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() =>
      expect(screen.queryByTestId('auto-evolve-quick-decisions-popover')).toBeNull()
    )
    expect(mocks.focusTerminalTabSurface).toHaveBeenCalledWith('tab-1', 'leaf-right-split')

    // Re-open and close via Esc also restores focus.
    mocks.focusTerminalTabSurface.mockClear()
    fireEvent.click(trigger)
    await screen.findByTestId('auto-evolve-quick-decisions-popover')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByTestId('auto-evolve-quick-decisions-popover')).toBeNull()
    )
    expect(mocks.focusTerminalTabSurface).toHaveBeenCalledWith('tab-1', 'leaf-right-split')

    // Re-open and deep-link to cross-project decision without switching worktree.
    mocks.focusTerminalTabSurface.mockClear()
    fireEvent.click(trigger)
    await screen.findByTestId('auto-evolve-quick-decisions-popover')
    const evidenceButtons = screen.getAllByRole('button', { name: /Compare options & evidence/i })
    fireEvent.click(evidenceButtons[1])

    expect(mocks.openAutoEvolvePage).toHaveBeenCalledWith(
      expect.objectContaining({
        view: 'decisions',
        decisionKey: 'shared-component-scope',
        openEvidence: true,
        returnLocation: expect.objectContaining({
          worktreeId: 'wt-fix-list-focus',
          terminalTabId: 'tab-1',
          terminalLeafId: 'leaf-right-split'
        })
      })
    )
    expect(mocks.setActiveWorktree).not.toHaveBeenCalled()
    expect(mocks.focusTerminalTabSurface).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('opens the same popover for guardrail stops and pending deliveries without decisions (#692)', async () => {
    setCenterApi({
      runs: [
        {
          repo: 'id:repo-swarm',
          project: 'swarm-orca',
          startsUsed: 0,
          maxStarts: 5,
          deadlineAt: NOW + 3_600_000,
          paused: false
        }
      ],
      stops: [
        {
          repo: 'id:repo-swarm',
          project: 'swarm-orca',
          code: 'runtime_mismatch',
          scope: 'global',
          triggeredAt: NOW
        }
      ],
      items: [
        {
          id: 'dl1',
          repo: 'id:repo-swarm',
          project: 'swarm-orca',
          issue: 700,
          title: 'Accepted delivery',
          state: 'accepted',
          kind: 'delivery',
          reason: 'accepted',
          head: 'abc',
          baselineOk: true,
          authorizationOk: true,
          budgetOk: true
        }
      ],
      policies: []
    })
    render(<SidebarAutoEvolveAttention />)

    const trigger = await screen.findByTestId('sidebar-auto-evolve-decisions-trigger')
    expect(trigger).toHaveTextContent(/guardrail stop/)
    expect(trigger).toHaveTextContent(/awaiting delivery/)

    fireEvent.click(trigger)
    const popover = await screen.findByTestId('auto-evolve-quick-decisions-popover')
    expect(popover).toHaveTextContent('Auto Evolve needs attention')
    expect(popover).toHaveTextContent('runtime mismatch · swarm-orca')

    // Guardrail stop deep-links into the activity view.
    fireEvent.click(screen.getByTestId('auto-evolve-popover-circuit-break'))
    expect(mocks.openAutoEvolvePage).toHaveBeenCalledWith(
      expect.objectContaining({
        view: 'activity',
        returnLocation: expect.objectContaining({ worktreeId: 'wt-fix-list-focus' })
      })
    )

    // Re-open: the pending delivery row deep-links into reviews.
    mocks.openAutoEvolvePage.mockClear()
    fireEvent.click(trigger)
    await screen.findByTestId('auto-evolve-quick-decisions-popover')
    fireEvent.click(screen.getByTestId('auto-evolve-popover-pending-deliveries'))
    expect(mocks.openAutoEvolvePage).toHaveBeenCalledWith(
      expect.objectContaining({
        view: 'reviews',
        returnLocation: expect.objectContaining({ worktreeId: 'wt-fix-list-focus' })
      })
    )
  })

  it('opens the unified popover from the collapsed badge for non-decision pending items (#692)', async () => {
    setCenterApi({
      runs: [],
      stops: [
        {
          repo: 'id:repo-swarm',
          project: 'swarm-orca',
          code: 'runtime_mismatch',
          scope: 'global',
          triggeredAt: NOW
        }
      ],
      items: [],
      policies: []
    })
    render(<CollapsedSidebarAutoEvolveBadge />)

    const badge = await screen.findByTestId('collapsed-sidebar-auto-evolve-badge')
    expect(badge).toHaveAccessibleName(/1 guardrail stop/i)
    fireEvent.click(badge)
    const popover = await screen.findByTestId('auto-evolve-quick-decisions-popover')
    expect(popover).toHaveTextContent('runtime mismatch · swarm-orca')
  })

  it('renders a single review-only count on the collapsed badge without a duplicated suffix (#692)', async () => {
    const snapshot = makeAttentionSnapshot()
    setCenterApi({
      ...snapshot,
      items: snapshot.items.filter((item) => item.kind === 'review'),
      stops: []
    })
    render(<CollapsedSidebarAutoEvolveBadge />)

    const badge = await screen.findByTestId('collapsed-sidebar-auto-evolve-badge')
    expect(badge).toHaveAccessibleName(/6 pending reviews/i)
    expect(badge).toHaveTextContent(/^6$/)
  })

  it('surfaces admitted pool resumes in the card, badge, and popover with repo+pool deep-links (#712)', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      stops: [
        {
          repo: 'id:repo-swarm',
          project: 'swarm-orca',
          scope: 'pool',
          target: 'pool-a',
          code: 'pool_cooldown',
          triggeredAt: NOW,
          poolAdmitted: true
        },
        {
          repo: 'id:repo-web',
          project: 'orca-web',
          scope: 'pool',
          target: 'pool-b',
          code: 'pool_held',
          triggeredAt: NOW,
          poolAdmitted: true
        },
        {
          repo: 'id:repo-swarm',
          project: 'swarm-orca',
          scope: 'pool',
          target: 'pool-c',
          code: 'consecutive_failures',
          triggeredAt: NOW,
          poolAdmitted: true
        },
        {
          repo: 'id:repo-swarm',
          project: 'swarm-orca',
          scope: 'pool',
          target: 'pool-c',
          code: 'window_below_reserve',
          triggeredAt: NOW,
          poolAdmitted: true
        }
      ],
      items: [],
      policies: []
    }
    setCenterApi(snapshot)
    render(
      <>
        <SidebarAutoEvolveAttention />
        <CollapsedSidebarAutoEvolveBadge />
      </>
    )

    const trigger = await screen.findByTestId('sidebar-auto-evolve-decisions-trigger')
    expect(trigger).toHaveTextContent('1 guardrail stop')
    expect(trigger).toHaveTextContent('2 pools ready to resume')

    const badge = screen.getByTestId('collapsed-sidebar-auto-evolve-badge')
    expect(badge).toHaveAccessibleName(/1 guardrail stop.*2 pools ready to resume/i)
    expect(badge).toHaveTextContent('3')

    fireEvent.click(trigger)
    const popover = await screen.findByTestId('auto-evolve-quick-decisions-popover')
    expect(popover).toHaveTextContent('2 pools ready to resume')
    expect(screen.getAllByTestId('auto-evolve-popover-pool-resume')).toHaveLength(2)
    expect(screen.getAllByTestId('auto-evolve-popover-circuit-break')).toHaveLength(1)
    expect(screen.getByTestId('auto-evolve-popover-circuit-break')).toHaveTextContent('Pool pool-c')
    expect(screen.getByTestId('auto-evolve-popover-circuit-break')).toHaveTextContent(
      'admitted · resume ready'
    )

    fireEvent.click(screen.getAllByTestId('auto-evolve-popover-pool-resume')[0])
    expect(mocks.openAutoEvolvePage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        view: 'activity',
        activityStop: { repo: 'id:repo-swarm', poolId: 'pool-a' },
        returnLocation: expect.objectContaining({ worktreeId: 'wt-fix-list-focus' })
      })
    )

    mocks.openAutoEvolvePage.mockClear()
    fireEvent.click(trigger)
    await screen.findByTestId('auto-evolve-quick-decisions-popover')
    fireEvent.click(screen.getByTestId('auto-evolve-popover-circuit-break'))
    expect(mocks.openAutoEvolvePage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        view: 'activity',
        activityStop: { repo: 'id:repo-swarm', poolId: 'pool-c' }
      })
    )
  })

  it('collapses to a single compact row when there are zero pending decisions and zero reviews', async () => {
    setCenterApi({
      runs: [
        {
          repo: 'id:repo-swarm',
          startsUsed: 0,
          maxStarts: 5,
          deadlineAt: NOW + 3_600_000,
          paused: false
        }
      ],
      items: [],
      policies: []
    })
    render(<SidebarAutoEvolveAttention />)

    const compact = await screen.findByTestId('sidebar-auto-evolve-compact-row')
    expect(compact).toHaveTextContent('Auto Evolve')
    expect(compact).toHaveTextContent('Running')
    expect(screen.queryByTestId('sidebar-auto-evolve-decisions-trigger')).toBeNull()
    expect(screen.queryByTestId('sidebar-auto-evolve-reviews-link')).toBeNull()
  })

  it('renders an accessible collapsed-sidebar indicator and restores origin terminal on return', async () => {
    setCenterApi(makeAttentionSnapshot())
    render(<CollapsedSidebarAutoEvolveBadge />)

    const badge = await screen.findByTestId('collapsed-sidebar-auto-evolve-badge')
    expect(badge).toHaveAccessibleName(/2 decisions pending.*Blocking 5 tasks.*6 pending reviews/i)

    returnToAutoEvolveOrigin({
      view: 'terminal',
      worktreeId: 'wt-fix-list-focus',
      tabType: 'terminal',
      terminalTabId: 'tab-1',
      terminalLeafId: 'leaf-right-split',
      label: 'fix-list-focus'
    })
    expect(mocks.closeAutoEvolvePage).toHaveBeenCalledWith('terminal')
    expect(mocks.focusTerminalTabSurface).toHaveBeenCalledWith('tab-1', 'leaf-right-split')
  })
})
