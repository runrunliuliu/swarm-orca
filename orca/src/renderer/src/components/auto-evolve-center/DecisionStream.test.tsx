// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveGoalProposal,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { DecisionStream } from './DecisionStream'

const navigationMocks = vi.hoisted(() => ({
  activateAndRevealWorktree: vi.fn(),
  activateTabAndFocusPane: vi.fn(),
  revealTaskWorkbenchDeliverTab: vi.fn()
}))

vi.mock('@/lib/worktree-activation', () => ({
  activateAndRevealWorktree: navigationMocks.activateAndRevealWorktree
}))

vi.mock('@/lib/activate-tab-and-focus-pane', () => ({
  activateTabAndFocusPane: navigationMocks.activateTabAndFocusPane
}))

vi.mock('@/lib/task-workbench/task-workbench-deliver-launch', () => ({
  revealTaskWorkbenchDeliverTab: navigationMocks.revealTaskWorkbenchDeliverTab
}))

const NOW = Date.now()

function makeModel(overrides: Partial<AutoEvolveCenterModel> = {}): AutoEvolveCenterModel {
  return {
    available: true,
    status: 'ready',
    snapshot: null,
    error: null,
    stale: false,
    fetchedAt: null,
    attention: null,
    now: NOW,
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

function makeDecision(overrides: Partial<AutoEvolveDecision> = {}): AutoEvolveDecision {
  return {
    key: 'k1',
    question: 'Pick a lane?',
    options: ['fast', 'safe'],
    validUntil: NOW + 60_000,
    type: 'technical',
    impact: '',
    recommended: 'safe',
    comparison: {},
    consequence: '',
    evidence: 'facts',
    rollback: '',
    reversibility: '',
    ...overrides
  }
}

function makeDecisionItem(id: string, overrides: Partial<AutoEvolveItem> = {}): AutoEvolveItem {
  return {
    id,
    repo: 'repo-a',
    issue: 1,
    title: `Task ${id}`,
    state: 'blocked',
    kind: 'decision',
    reason: 'needs choice',
    head: 'abc123',
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    decision: makeDecision(),
    ...overrides
  }
}

function makeSnapshot(items: AutoEvolveItem[]): AutoEvolveCenterSnapshot {
  return {
    runs: [
      { repo: 'repo-a', startsUsed: 0, maxStarts: 5, deadlineAt: NOW + 3_600_000, paused: false }
    ],
    items,
    policies: []
  }
}

afterEach(() => {
  cleanup()
  navigationMocks.activateAndRevealWorktree.mockReset()
  navigationMocks.activateTabAndFocusPane.mockReset()
  navigationMocks.revealTaskWorkbenchDeliverTab.mockReset()
  useAppStore.setState({
    worktreesByRepo: {},
    tabsByWorktree: {},
    terminalLayoutsByTabId: {},
    ptyIdsByTabId: {},
    agentStatusByPaneKey: {}
  })
})

describe('DecisionStream drawer', () => {
  it('submits the item ids frozen when the drawer opened, not a refreshed group', async () => {
    const model = makeModel()
    const { rerender } = render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([makeDecisionItem('i1'), makeDecisionItem('i2')])}
      />
    )

    // Open the drawer through an option card (freezes ids i1+i2).
    fireEvent.click(screen.getByRole('button', { name: /fast/ }))
    await screen.findByTestId('decision-detail-sheet')

    // A poll lands mid-review: the same decision.key gains a third member.
    rerender(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1'),
          makeDecisionItem('i2'),
          makeDecisionItem('i3')
        ])}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Confirm decision' }))
    await waitFor(() => expect(model.decide).toHaveBeenCalledTimes(1))
    expect(model.decide).toHaveBeenCalledWith(['i1', 'i2'], 'fast', 'once')
  })

  it('disables confirm when a poll makes every frozen member unready', async () => {
    const model = makeModel()
    const { rerender } = render(
      <DecisionStream model={model} snapshot={makeSnapshot([makeDecisionItem('i1')])} />
    )
    fireEvent.click(screen.getByRole('button', { name: /fast/ }))
    await screen.findByTestId('decision-detail-sheet')
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeEnabled()

    rerender(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', { baselineOk: false, authorizationOk: false, budgetOk: false })
        ])}
      />
    )
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
  })

  it('keeps confirm disabled for an expired group', async () => {
    const model = makeModel({ now: NOW + 120_000 })
    render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', { decision: makeDecision({ validUntil: NOW + 60_000 }) })
        ])}
      />
    )
    // Expired groups cannot open the drawer through option cards.
    expect(screen.getByRole('button', { name: /fast/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    await screen.findByTestId('decision-detail-sheet')
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
  })

  it('keeps confirm disabled while every member fails the pre-resume recheck', async () => {
    const model = makeModel()
    render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', { baselineOk: false, authorizationOk: false, budgetOk: false })
        ])}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    await screen.findByTestId('decision-detail-sheet')
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
    expect(model.decide).not.toHaveBeenCalled()
  })

  it('lists resume blockers and offers takeover for an unrecoverable decision', async () => {
    const model = makeModel()
    render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', {
            attemptId: 'attempt-1',
            taskKey: 'task-key-1',
            authorizationOk: false,
            decision: makeDecision({ type: 'mentor_escalate' }),
            decisionBlockers: [
              'Authorization inactive or expired. Verify and renew the original grant.'
            ],
            requiresTakeover: true
          })
        ])}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    const sheet = await screen.findByTestId('decision-detail-sheet')
    expect(within(sheet).getByTestId('decision-blockers')).toHaveTextContent(
      'Authorization inactive or expired'
    )
    // Confirm stays disabled — the blockers cannot be cleared by deciding.
    expect(within(sheet).getByRole('button', { name: 'Confirm decision' })).toBeDisabled()

    fireEvent.click(within(sheet).getByRole('button', { name: 'Take over…' }))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Confirm takeover' }))
    await waitFor(() => expect(model.takeover).toHaveBeenCalledTimes(1))
    expect(model.takeover).toHaveBeenCalledWith(
      'repo-a',
      'attempt-1',
      expect.objectContaining({ taskKey: 'task-key-1', process: 'unknown' })
    )
    expect(model.decide).not.toHaveBeenCalled()
  })

  it('offers takeover for a transiently blocked mentor escalation too', async () => {
    const model = makeModel()
    render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', {
            attemptId: 'attempt-1',
            taskKey: 'task-key-1',
            authorizationOk: false,
            decision: makeDecision({ type: 'mentor_escalate' }),
            decisionBlockers: ['Paused (pool pool, user_pause). Resolve the stop and resume scheduling.']
          })
        ])}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    const sheet = await screen.findByTestId('decision-detail-sheet')
    const blockers = within(sheet).getByTestId('decision-blockers')
    expect(blockers).toHaveTextContent('Paused (pool pool, user_pause)')
    expect(blockers).toHaveTextContent('take over the attempt')
    fireEvent.click(within(blockers).getByRole('button', { name: 'Take over…' }))
    fireEvent.click(within(blockers).getByRole('button', { name: 'Confirm takeover' }))
    await waitFor(() => expect(model.takeover).toHaveBeenCalledTimes(1))
    expect(model.takeover).toHaveBeenCalledWith(
      'repo-a',
      'attempt-1',
      expect.objectContaining({ taskKey: 'task-key-1' })
    )
  })

  it('never preselects the recommendation; confirm waits for an explicit pick', async () => {
    const model = makeModel()
    render(
      <DecisionStream model={model} snapshot={makeSnapshot([makeDecisionItem('i1')])} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    await screen.findByTestId('decision-detail-sheet')
    // 'safe' is recommended but only carries the marker badge — no radio checked.
    expect(screen.getByRole('radio', { name: /safe/ })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
    fireEvent.click(screen.getByRole('radio', { name: /fast/ }))
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeEnabled()
  })

  it('blocks a stale submit with a reason when the group was handled elsewhere', async () => {
    const model = makeModel()
    const { rerender } = render(
      <DecisionStream model={model} snapshot={makeSnapshot([makeDecisionItem('i1')])} />
    )
    fireEvent.click(screen.getByRole('button', { name: /fast/ }))
    await screen.findByTestId('decision-detail-sheet')

    // Another window answered: the item is no longer a pending decision.
    rerender(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', { kind: 'notification', decision: undefined })
        ])}
      />
    )
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
    expect(screen.getByText(/no longer pending/i)).toBeInTheDocument()
    expect(model.decide).not.toHaveBeenCalled()
  })

  it('shows the per-item receipt when a group submit partially applies', async () => {
    const model = makeModel({
      decide: vi.fn(async () => ({
        outcomes: { i1: 'applied', i2: 'recheck_failed' },
        applied: ['i1'],
        reported: true
      }))
    })
    render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([makeDecisionItem('i1'), makeDecisionItem('i2')])}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /fast/ }))
    await screen.findByTestId('decision-detail-sheet')
    fireEvent.click(screen.getByRole('button', { name: 'Confirm decision' }))
    await screen.findByTestId('decision-result')
    expect(screen.getByText('Resumed')).toBeInTheDocument()
    expect(screen.getByText('Pre-resume recheck failed')).toBeInTheDocument()
  })

  it('opens the exact requested decision when fresh, and warns without selecting another when missing/expired/changed', async () => {
    const model = makeModel()
    const snapshot = makeSnapshot([
      makeDecisionItem('i1', { decision: makeDecision({ key: 'k1', question: 'First question?' }) }),
      makeDecisionItem('i2', { decision: makeDecision({ key: 'k2', question: 'Second question?' }) })
    ])
    const onDismiss = vi.fn()

    // Fresh match with openEvidence opens k2 directly, rings its card, and consumes the request.
    const { rerender } = render(
      <DecisionStream
        model={model}
        snapshot={snapshot}
        onDismissRequestedDecision={onDismiss}
        requestedDecision={{ key: 'k2', question: 'Second question?', openEvidence: true, refreshing: false, nonce: 1 }}
      />
    )
    const sheet = await screen.findByTestId('decision-detail-sheet')
    expect(within(sheet).getByText('Second question?')).toBeInTheDocument()
    const card = document.querySelector('[data-decision-key="k2"]')
    expect(card?.className).toContain('ring-2')
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // Missing (already handled) target shows alert and does NOT open k1 or k2.
    rerender(
      <DecisionStream
        model={model}
        snapshot={snapshot}
        onDismissRequestedDecision={onDismiss}
        requestedDecision={{ key: 'handled-key', question: 'Handled item', openEvidence: true, refreshing: false, nonce: 2 }}
      />
    )
    const missingNotice = screen.getByTestId('decision-navigation-notice')
    expect(missingNotice).toHaveAttribute('data-notice-status', 'missing')
    expect(missingNotice).toHaveTextContent('Handled item')
    expect(screen.queryByTestId('decision-detail-sheet')).toBeNull()

    // Expired target shows alert instead of auto-opening.
    rerender(
      <DecisionStream
        model={makeModel({ now: NOW + 120_000 })}
        snapshot={snapshot}
        onDismissRequestedDecision={onDismiss}
        requestedDecision={{ key: 'k1', question: 'First question?', openEvidence: true, refreshing: false, nonce: 3 }}
      />
    )
    const expiredNotice = screen.getByTestId('decision-navigation-notice')
    expect(expiredNotice).toHaveAttribute('data-notice-status', 'expired')
    expect(screen.queryByTestId('decision-detail-sheet')).toBeNull()

    // Version changed target shows alert instead of auto-opening.
    rerender(
      <DecisionStream
        model={model}
        snapshot={snapshot}
        onDismissRequestedDecision={onDismiss}
        requestedDecision={{
          key: 'k1',
          signature: 'outdated-signature',
          question: 'First question?',
          openEvidence: true,
          refreshing: false,
          nonce: 4
        }}
      />
    )
    const changedNotice = screen.getByTestId('decision-navigation-notice')
    expect(changedNotice).toHaveAttribute('data-notice-status', 'changed')
    expect(screen.queryByTestId('decision-detail-sheet')).toBeNull()
  })

  it('refuses to evaluate a requested decision when the snapshot re-read failed', async () => {
    const model = makeModel()
    const snapshot = makeSnapshot([
      makeDecisionItem('i1', { decision: makeDecision({ key: 'k1', question: 'First question?' }) })
    ])
    render(
      <DecisionStream
        model={model}
        snapshot={snapshot}
        requestedDecision={{ key: 'k1', question: 'First question?', openEvidence: true, refreshing: false, refreshFailed: true, nonce: 1 }}
      />
    )
    const notice = screen.getByTestId('decision-navigation-notice')
    expect(notice).toHaveAttribute('data-notice-status', 'refresh-failed')
    expect(screen.queryByTestId('decision-detail-sheet')).toBeNull()
  })

  it('orders cards by the shared attention ranking and keeps expired last', () => {
    const model = makeModel()
    // Partition order is size-then-deadline: the expired two-member group
    // sorts first there, but the attention ranking must push it last and
    // order the live groups by impact.
    const expired = [
      makeDecisionItem('e1', {
        decision: makeDecision({ key: 'exp', validUntil: NOW - 1_000 })
      }),
      makeDecisionItem('e2', {
        decision: makeDecision({ key: 'exp', validUntil: NOW - 1_000 })
      })
    ]
    const lowImpact = makeDecisionItem('l1', {
      decision: makeDecision({ key: 'low', impact: 'low', validUntil: NOW + 30 * 60_000 })
    })
    const highImpact = makeDecisionItem('h1', {
      decision: makeDecision({ key: 'high', impact: 'high', validUntil: NOW + 50 * 60_000 })
    })
    render(
      <DecisionStream model={model} snapshot={makeSnapshot([...expired, lowImpact, highImpact])} />
    )
    const keys = screen
      .getAllByTestId('decision-group-card')
      .map((card) => card.getAttribute('data-decision-key'))
    expect(keys).toEqual(['high', 'low', 'exp'])
    // The expired card still carries its badge — expiry is shown, not hidden.
    expect(screen.getByText('Expired')).toBeInTheDocument()
  })

  it('disables every confirm path while the snapshot is stale', async () => {
    const model = makeModel({ stale: true })
    render(<DecisionStream model={model} snapshot={makeSnapshot([makeDecisionItem('i1')])} />)
    expect(screen.getByRole('button', { name: /fast/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Choose…' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    await screen.findByTestId('decision-detail-sheet')
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
    expect(model.decide).not.toHaveBeenCalled()
  })
})

describe('DecisionDetailSheet permission decision', () => {
  function makePermissionItem(
    overrides: Partial<AutoEvolveItem> = {},
    decisionOverrides: Partial<AutoEvolveDecision> = {}
  ): AutoEvolveItem {
    return makeDecisionItem('perm-1', {
      issue: 419,
      issueUrl: 'https://github.com/example/swarm-orca/issues/419',
      title: 'Surface permission blocking in Auto Evolve center',
      agent: 'codex',
      modelId: 'gpt-6.2-sol',
      poolId: 'codex_code_plan',
      decision: makeDecision({
        key: 'perm:419:term_419',
        type: 'permission',
        question: 'Agent is waiting for permission approval in terminal',
        options: ['continue', 'keep_waiting'],
        recommended: 'continue',
        evidence: 'terminal.agentStatus -> status=permission',
        reversibility: 'reversible',
        comparison: {
          continue: {
            benefit: 'Resumes tick reconciliation',
            cost: 'None',
            risk: 'Re-surfaces if still blocked'
          },
          keep_waiting: {
            benefit: 'Keeps task paused',
            cost: 'Counts toward backlog',
            risk: 'Expires at deadline'
          }
        },
        context: {
          worktreeId: 'repo-a::/tmp/wt-419',
          terminalHandle: 'term_419',
          agentStatus: { status: 'permission', isRunningAgent: true }
        },
        ...decisionOverrides
      }),
      ...overrides
    })
  }

  function seedWorktreeAndTerminal(args: {
    worktreeId: string
    tabId?: string
    leafId?: string
    ptyId?: string
    agentStatusTerminalHandle?: string
  }): void {
    const tabId = args.tabId ?? 'tab-419'
    const leafId = args.leafId ?? 'leaf-419'
    const worktree = {
      id: args.worktreeId,
      repoId: 'repo-a',
      path: '/tmp/wt-419',
      head: 'abc123',
      branch: 'issue-419',
      isBare: false,
      isMainWorktree: false,
      displayName: 'issue-419-be8a3066',
      comment: '',
      linkedIssue: 419,
      linkedLinearIssue: null,
      linkedPR: null,
      isArchived: false,
      isUnread: false,
      isPinned: false,
      sortOrder: 0,
      lastActivityAt: NOW
    }
    const tab = {
      id: tabId,
      ptyId: args.ptyId ?? null,
      worktreeId: args.worktreeId,
      title: 'codex',
      customTitle: null,
      color: null,
      sortOrder: 0,
      createdAt: NOW
    }
    useAppStore.setState({
      worktreesByRepo: { 'repo-a': [worktree] },
      tabsByWorktree: { [args.worktreeId]: [tab] },
      terminalLayoutsByTabId: args.ptyId
        ? {
            [tabId]: {
              root: { type: 'leaf', leafId },
              activeLeafId: leafId,
              expandedLeafId: null,
              ptyIdsByLeafId: { [leafId]: args.ptyId }
            }
          }
        : {},
      ptyIdsByTabId: args.ptyId ? { [tabId]: [args.ptyId] } : {},
      agentStatusByPaneKey: args.agentStatusTerminalHandle
        ? {
            [`${tabId}:${leafId}`]: {
              state: 'blocked',
              stateHistory: [],
              prompt: '',
              stateStartedAt: NOW,
              paneKey: `${tabId}:${leafId}`,
              agentType: 'codex',
              tabId,
              worktreeId: args.worktreeId,
              terminalHandle: args.agentStatusTerminalHandle,
              updatedAt: NOW
            }
          }
        : {}
    })
  }

  it('renders context section (badges, issue link, terminal handle), locks scope to once, keeps keep_waiting non-submittable, and submits continue with once', async () => {
    seedWorktreeAndTerminal({
      worktreeId: 'repo-a::/tmp/wt-419',
      ptyId: 'term_419'
    })
    const model = makeModel()
    render(<DecisionStream model={model} snapshot={makeSnapshot([makePermissionItem()])} />)

    // keep_waiting is not a clickable button on the group card either.
    expect(screen.queryByRole('button', { name: /keep_waiting/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    const sheet = await screen.findByTestId('decision-detail-sheet')

    // Context section: agent/model/pool badges, issue link, workspace, terminal handle.
    const ctx = within(sheet).getByTestId('permission-decision-context')
    const badges = within(ctx).getByTestId('permission-context-badges')
    expect(within(badges).getByText('codex')).toBeInTheDocument()
    expect(within(badges).getByText('gpt-6.2-sol')).toBeInTheDocument()
    expect(within(badges).getByText('codex_code_plan')).toBeInTheDocument()
    const issueLink = within(ctx).getByRole('link', { name: '#419' })
    expect(issueLink).toHaveAttribute('href', 'https://github.com/example/swarm-orca/issues/419')
    expect(within(ctx).getByText('issue-419-be8a3066')).toBeInTheDocument()
    expect(within(ctx).getByTestId('permission-terminal-handle')).toHaveTextContent('term_419')

    // Common fields remain intact.
    expect(
      within(sheet).getByText('Agent is waiting for permission approval in terminal')
    ).toBeInTheDocument()
    expect(
      within(sheet).getByText('terminal.agentStatus -> status=permission')
    ).toBeInTheDocument()
    expect(within(sheet).getByText(/Resumes tick reconciliation/)).toBeInTheDocument()

    // Scope picker is hidden: project / all / deny are not offered.
    expect(within(sheet).queryByText('3. Decision scope')).toBeNull()
    expect(within(sheet).queryByText(/Allow for this project/i)).toBeNull()
    expect(within(sheet).queryByText(/Allow for all authorized projects/i)).toBeNull()
    expect(within(sheet).queryByText(/Never allow this option/i)).toBeNull()

    // Only `continue` enters the radiogroup; `keep_waiting` is rendered outside as non-submittable.
    const radiogroup = within(sheet).getByRole('radiogroup')
    const radios = within(radiogroup).getAllByRole('radio')
    expect(radios).toHaveLength(1)
    expect(radios[0]).toHaveTextContent(/continue/)
    expect(within(radiogroup).queryByText(/keep_waiting/)).toBeNull()

    const keepWaitingNote = within(sheet).getByTestId('decision-option-note')
    expect(keepWaitingNote).toHaveAttribute('data-option', 'keep_waiting')
    expect(keepWaitingNote).toHaveTextContent(/Not submittable/)
    expect(keepWaitingNote).toHaveTextContent(/Counts toward backlog/)

    // Confirm stays disabled until `continue` is picked, then submits ('continue', 'once').
    const confirmBtn = within(sheet).getByRole('button', { name: 'Confirm and continue' })
    expect(confirmBtn).toBeDisabled()
    fireEvent.click(radios[0])
    expect(confirmBtn).toBeEnabled()
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(model.decide).toHaveBeenCalledTimes(1))
    expect(model.decide).toHaveBeenCalledWith(['perm-1'], 'continue', 'once')
  })

  it('activates worktree and focuses the matching terminal pane by terminalHandle without calling revealTaskWorkbenchDeliverTab', async () => {
    seedWorktreeAndTerminal({
      worktreeId: 'repo-a::/tmp/wt-419',
      tabId: 'tab-split',
      leafId: 'leaf-right',
      ptyId: 'remote:env-1@@term_419'
    })
    navigationMocks.activateAndRevealWorktree.mockReturnValue({ primaryTabId: 'tab-split' })

    const model = makeModel()
    render(<DecisionStream model={model} snapshot={makeSnapshot([makePermissionItem()])} />)

    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    const sheet = await screen.findByTestId('decision-detail-sheet')
    const openBtn = within(sheet).getByTestId('permission-open-terminal')
    expect(openBtn).toBeEnabled()

    fireEvent.click(openBtn)
    expect(navigationMocks.activateAndRevealWorktree).toHaveBeenCalledWith('repo-a::/tmp/wt-419')
    expect(navigationMocks.activateTabAndFocusPane).toHaveBeenCalledWith(
      'tab-split',
      'leaf-right',
      { flashFocusedPane: true }
    )
    expect(navigationMocks.revealTaskWorkbenchDeliverTab).not.toHaveBeenCalled()
  })

  it('disables the open-terminal CTA when the worktree is not present on this host', async () => {
    const model = makeModel()
    render(<DecisionStream model={model} snapshot={makeSnapshot([makePermissionItem()])} />)

    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    const sheet = await screen.findByTestId('decision-detail-sheet')
    expect(within(sheet).getByTestId('permission-open-terminal')).toBeDisabled()
  })
})

describe('DecisionStream goals proposals (#770)', () => {
  function makeProposal(
    overrides: Partial<AutoEvolveGoalProposal> = {}
  ): AutoEvolveGoalProposal {
    return {
      id: 'prop-1',
      repo: 'id:repo-1',
      status: 'pending',
      baseVersion: 3,
      targetVersion: 4,
      createdAt: NOW - 60_000,
      summary: 'Archive stale goal',
      draftGoals: [],
      changes: { archive: [{ id: 'g2', reason: 'no hits' }] },
      ...overrides
    }
  }

  function makeProposalSnapshot(
    proposal: AutoEvolveGoalProposal
  ): AutoEvolveCenterSnapshot {
    return {
      ...makeSnapshot([]),
      goalProposals: [
        {
          repo: proposal.repo,
          project: 'example/swarm-orca',
          pending: proposal,
          history: []
        }
      ]
    }
  }

  it('streams the pending proposal as a product card and hands the draft to Goals', () => {
    const proposal = makeProposal()
    const onOpenProposalInGoals = vi.fn()
    render(
      <DecisionStream
        model={makeModel()}
        snapshot={makeProposalSnapshot(proposal)}
        onOpenProposalInGoals={onOpenProposalInGoals}
      />
    )

    const card = screen.getByTestId('ae-goals-proposal-card')
    expect(within(card).getByText('Goals proposal')).toBeInTheDocument()

    // The proposal counts as the product direction bucket for the filter pills.
    fireEvent.click(screen.getByRole('button', { name: 'Product' }))
    expect(screen.getByTestId('ae-goals-proposal-card')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('ae-proposal-edit'))
    expect(onOpenProposalInGoals).toHaveBeenCalledWith(proposal, 'id:repo-1')
  })

  it('hides the proposal card under a non-product type filter', () => {
    const proposal = makeProposal()
    const withDecision: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([makeDecisionItem('i1')]),
      goalProposals: makeProposalSnapshot(proposal).goalProposals
    }
    render(
      <DecisionStream
        model={makeModel()}
        snapshot={withDecision}
        onOpenProposalInGoals={vi.fn()}
      />
    )
    expect(screen.getByTestId('ae-goals-proposal-card')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Technical' }))
    expect(screen.queryByTestId('ae-goals-proposal-card')).not.toBeInTheDocument()
  })
})
