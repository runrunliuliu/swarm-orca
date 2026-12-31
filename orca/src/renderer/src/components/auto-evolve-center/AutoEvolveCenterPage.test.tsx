// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveItem,
  AutoEvolveRun
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import type { RequestedDecisionTarget } from './DecisionStream'
import { AutoEvolveCenterPage } from './AutoEvolveCenterPage'

const NOW = Date.now()

function makeModel(snapshot: AutoEvolveCenterSnapshot): AutoEvolveCenterModel {
  return {
    available: true,
    status: 'ready',
    snapshot,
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
    loadTickLog: vi.fn(async () => null)
  }
}

function run(repo: string, project: string): AutoEvolveRun {
  return {
    repo,
    project,
    startsUsed: 1,
    maxStarts: 3,
    deadlineAt: NOW + 60_000,
    paused: false
  }
}

function decision(key: string, question: string): AutoEvolveDecision {
  return {
    key,
    question,
    options: ['yes', 'no'],
    validUntil: NOW + 60_000,
    type: 'technical',
    impact: '',
    recommended: 'yes',
    comparison: {},
    consequence: '',
    evidence: '',
    rollback: '',
    reversibility: ''
  }
}

function decisionItem(
  id: string,
  repo: string,
  project: string,
  key: string,
  question: string
): AutoEvolveItem {
  return {
    id,
    repo,
    project,
    issue: 1,
    title: id,
    state: 'NeedsDecision',
    kind: 'decision',
    reason: 'needs choice',
    head: 'abc123',
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    decision: decision(key, question)
  }
}

function twoProjectSnapshot(): AutoEvolveCenterSnapshot {
  return {
    runs: [run('repo-a', 'alpha/project'), run('repo-b', 'beta/project')],
    items: [
      decisionItem('a-item', 'repo-a', 'alpha/project', 'a-decision', 'Alpha choice'),
      decisionItem('b-item', 'repo-b', 'beta/project', 'b-decision', 'Beta choice')
    ],
    policies: []
  }
}

afterEach(() => {
  cleanup()
})

describe('AutoEvolveCenterPage project filter', () => {
  it('switches the whole center scope and follows a deep link to a filtered-out decision', async () => {
    const user = userEvent.setup()
    const snapshot = twoProjectSnapshot()
    const model = makeModel(snapshot)
    const onViewChange = vi.fn()
    const requested: RequestedDecisionTarget = {
      key: 'b-decision',
      refreshing: false,
      nonce: 1
    }
    const { rerender } = render(
      <AutoEvolveCenterPage
        model={model}
        view="decisions"
        onViewChange={onViewChange}
        requestedDecision={null}
      />
    )

    const switcher = screen.getByRole('button', {
      name: 'Filter Auto Evolve by project'
    })
    expect(switcher).toHaveTextContent('All projects (2)')
    expect(screen.getByText('Alpha choice')).toBeInTheDocument()
    expect(screen.getByText('Beta choice')).toBeInTheDocument()

    await user.click(switcher)
    await user.click(await screen.findByRole('menuitem', { name: /alpha\/project/ }))
    expect(screen.getByText('Alpha choice')).toBeInTheDocument()
    expect(screen.queryByText('Beta choice')).not.toBeInTheDocument()
    expect(switcher).toHaveTextContent('alpha/project')

    rerender(
      <AutoEvolveCenterPage
        model={model}
        view="decisions"
        onViewChange={onViewChange}
        requestedDecision={requested}
      />
    )

    await waitFor(() => expect(switcher).toHaveTextContent('beta/project'))
    expect(screen.getByText('Beta choice')).toBeInTheDocument()
    expect(screen.queryByText('Alpha choice')).not.toBeInTheDocument()
  })
})
