// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutoEvolveGoalsDirection } from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { GoalsDirectionCard } from './GoalsDirectionCard'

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

function makeDirection(
  overrides: Partial<AutoEvolveGoalsDirection> = {}
): AutoEvolveGoalsDirection {
  return {
    repo: 'id:repo-1',
    project: 'example/swarm-orca',
    docPaths: ['swarm/docs/design/auto-evolve/README.md'],
    summary: 'short summary',
    updatedAt: NOW,
    configured: true,
    ...overrides
  }
}

function renderCard(
  direction: AutoEvolveGoalsDirection | undefined,
  model: AutoEvolveCenterModel = makeModel()
) {
  return render(
    <GoalsDirectionCard direction={direction} repo="id:repo-1" now={NOW} model={model} />
  )
}

afterEach(cleanup)

describe('GoalsDirectionCard', () => {
  it('renders the summary as safe Markdown and keeps single newlines', () => {
    const summary = ['# North star', '', 'First line', 'Second line', '', '- item one'].join('\n')
    renderCard(makeDirection({ summary }))

    const box = screen.getByTestId('ae-goals-direction-summary')
    expect(box.querySelector('h1')).toHaveTextContent('North star')
    expect(box.querySelectorAll('li')).toHaveLength(1)
    // remark-breaks keeps the single newline inside the first paragraph.
    expect(box.querySelector('br')).not.toBeNull()
    expect(screen.queryByRole('button', { name: /expand full text/i })).not.toBeInTheDocument()
  })

  it('collapses a long summary and toggles expand/collapse', () => {
    const summary = 'x'.repeat(300)
    renderCard(makeDirection({ summary }))

    const box = screen.getByTestId('ae-goals-direction-summary')
    expect(box).toHaveClass('ae-direction-summary--collapsed')

    const expand = screen.getByRole('button', { name: /expand full text \(300 chars\)/i })
    fireEvent.click(expand)
    expect(box).not.toHaveClass('ae-direction-summary--collapsed')
    expect(screen.getByRole('button', { name: /collapse/i })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /collapse/i }))
    expect(box).toHaveClass('ae-direction-summary--collapsed')
  })

  it('shows compact doc chips with the full path on hover and folds past three', () => {
    const docPaths = [
      'swarm/docs/design/auto-evolve/alpha.md',
      'swarm/docs/design/auto-evolve/beta.md',
      'docs/gamma.md',
      'docs/delta.md',
      'docs/epsilon.md'
    ]
    renderCard(makeDirection({ docPaths }))

    expect(screen.getByText('auto-evolve/alpha.md')).toHaveAttribute(
      'title',
      'swarm/docs/design/auto-evolve/alpha.md'
    )
    expect(screen.getByText('docs/gamma.md')).toBeInTheDocument()
    expect(screen.queryByText('docs/delta.md')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /\+2 more/i }))
    expect(screen.getByText('docs/delta.md')).toBeInTheDocument()
    expect(screen.getByText('docs/epsilon.md')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /\+2 more/i })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /collapse/i }))
    expect(screen.queryByText('docs/delta.md')).not.toBeInTheDocument()
  })

  it('shows the cache hint only while editing and counts summary characters', () => {
    renderCard(makeDirection({ summary: 'hello' }))
    expect(
      screen.queryByText(/stored independently in goals-direction\.json/i)
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /edit direction/i }))
    expect(screen.getByText(/stored independently in goals-direction\.json/i)).toBeInTheDocument()

    const textarea = screen.getByLabelText(/direction summary/i)
    expect(textarea).toHaveAttribute('rows', '10')
    expect(screen.getByText(/5 \/ 4,000/)).toBeInTheDocument()
  })

  it('blocks saving an over-limit summary', async () => {
    const saveGoalDirection = vi.fn(async () => true)
    renderCard(makeDirection({ summary: 'seed' }), makeModel({ saveGoalDirection }))

    fireEvent.click(screen.getByRole('button', { name: /edit direction/i }))
    fireEvent.change(screen.getByLabelText(/direction summary/i), {
      target: { value: 'y'.repeat(4001) }
    })

    expect(screen.getByText(/exceeds the 4,000-character limit/i)).toBeInTheDocument()
    const save = screen.getByRole('button', { name: /save direction/i })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(saveGoalDirection).not.toHaveBeenCalled()
  })

  it('keeps the last-update stamp in the card header', () => {
    renderCard(makeDirection())
    expect(screen.getByText(/last update:/i)).toBeInTheDocument()
  })
})
