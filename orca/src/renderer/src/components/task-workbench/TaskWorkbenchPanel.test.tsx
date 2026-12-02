// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { TaskWorkbenchPanel } from './TaskWorkbenchPanel'
import type { TaskWorkbenchLayout, TaskWorkbenchView } from './task-workbench-view'

const LAYOUT: TaskWorkbenchLayout = {
  columns: 'single',
  delivery: 'collapsed',
  agentHistory: 'expanded',
  spend: 'summary',
  workspaces: 'empty'
}

function emptyView(overrides: Partial<TaskWorkbenchView> = {}): TaskWorkbenchView {
  return {
    identity: { kind: 'workspace', primaryWorktreeId: 'wt-fixture' },
    title: 'Remote-only task',
    defaultWorkspace: { workspaceId: '', source: 'none' },
    agents: [],
    workspaces: [],
    spend: { kind: 'unavailable', reason: 'no_matching_session' },
    ...overrides
  }
}

afterEach(() => cleanup())

describe('TaskWorkbenchPanel', () => {
  it('renders an undetermined remote-history degradation instead of never started or zero sections', () => {
    render(
      <TaskWorkbenchPanel
        view={emptyView({
          recordSource: {
            environmentIds: [],
            blocksFinalAbsence: true,
            candidateFailure: 'undetermined',
            answered: [],
            unavailable: [],
            conflicts: [],
            pending: false
          }
        })}
        layout={LAYOUT}
      />
    )

    expect(screen.getByTestId('task-workbench-history-source-undetermined')).toBeInTheDocument()
    expect(screen.queryByTestId('task-workbench-empty-state')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-workbench-agents')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-workbench-facts')).not.toBeInTheDocument()
    expect(screen.queryByText(/\$0|0 tokens/i)).not.toBeInTheDocument()
  })

  it('keeps never started reachable after every selected source answered empty', () => {
    render(
      <TaskWorkbenchPanel
        view={emptyView({
          recordSource: {
            environmentIds: ['env-a'],
            blocksFinalAbsence: true,
            answered: ['env-a'],
            unavailable: [],
            conflicts: [],
            pending: false
          }
        })}
        layout={LAYOUT}
      />
    )

    expect(screen.getByTestId('task-workbench-empty-state')).toBeInTheDocument()
  })

  it('keeps the local Create action when only fallback remote history is unavailable', () => {
    render(
      <TaskWorkbenchPanel
        view={emptyView({
          recordSource: {
            environmentIds: ['env-a'],
            answered: [],
            unavailable: [{ environmentId: 'env-a', failure: 'repo-unknown' }],
            conflicts: [],
            pending: false
          }
        })}
        layout={LAYOUT}
      />
    )

    expect(screen.getByTestId('task-workbench-history-source-unavailable')).toBeInTheDocument()
    expect(screen.getByTestId('task-workbench-empty-state')).toBeInTheDocument()
    expect(screen.getByTestId('task-workbench-workspaces-create')).toBeInTheDocument()
  })

  it('does not flash never started or no-data sections while discovery is pending', () => {
    render(<TaskWorkbenchPanel view={emptyView({ historyPending: true })} layout={LAYOUT} />)

    expect(screen.queryByTestId('task-workbench-empty-state')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-workbench-agents')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-workbench-facts')).not.toBeInTheDocument()
  })

  it('blocks local Create when a required remote source is unsupported', () => {
    render(
      <TaskWorkbenchPanel
        view={emptyView({
          recordSource: {
            environmentIds: ['env-a'],
            blocksFinalAbsence: true,
            answered: [],
            unavailable: [{ environmentId: 'env-a', failure: 'unsupported' }],
            conflicts: [],
            pending: false
          }
        })}
        layout={LAYOUT}
      />
    )

    expect(screen.getByTestId('task-workbench-history-source-unavailable')).toBeInTheDocument()
    expect(screen.queryByTestId('task-workbench-empty-state')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-workbench-workspaces-create')).not.toBeInTheDocument()
  })

  /** A view whose retrospective data exists but says nothing: the face must still
   *  render one fact row (§7.14.3 forbids the silent block). */
  function notRunView(overrides: Partial<TaskWorkbenchView> = {}): TaskWorkbenchView {
    return emptyView({
      retrospective: {
        state: 'unknown',
        answer: 'unknown (no retrospective report registered for issue #124)',
        rows: [],
        noneReasons: [],
        skippedLines: [],
        tailIncomplete: false
      },
      ...overrides
    })
  }

  it('renders the retrospective face after the facts strip when the view carries one', () => {
    render(<TaskWorkbenchPanel view={notRunView()} layout={LAYOUT} />)

    const facts = screen.getByTestId('task-workbench-facts')
    const retrospective = screen.getByTestId('task-workbench-retrospective')
    expect(retrospective).toHaveAttribute('data-wb-state', 'unknown')
    // Exported bits: DOCUMENT_POSITION_FOLLOWING means the face comes later.
    expect(
      facts.compareDocumentPosition(retrospective) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('renders the retrospective face in the narrow layout too, last', () => {
    render(<TaskWorkbenchPanel view={notRunView()} layout={{ ...LAYOUT, columns: 'single' }} />)

    const agents = screen.getByTestId('task-workbench-agents')
    const retrospective = screen.getByTestId('task-workbench-retrospective')
    expect(
      agents.compareDocumentPosition(retrospective) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('renders no retrospective face when the view carries no retrospective data', () => {
    render(<TaskWorkbenchPanel view={emptyView()} layout={LAYOUT} />)

    expect(screen.queryByTestId('task-workbench-retrospective')).not.toBeInTheDocument()
  })

  it('keeps the retrospective fact visible while history discovery is pending', () => {
    render(<TaskWorkbenchPanel view={notRunView({ historyPending: true })} layout={LAYOUT} />)

    expect(screen.getByTestId('task-workbench-retrospective')).toBeInTheDocument()
    expect(screen.queryByTestId('task-workbench-facts')).not.toBeInTheDocument()
  })
})
