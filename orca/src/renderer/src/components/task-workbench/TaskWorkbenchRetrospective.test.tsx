// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { TaskWorkbenchRetrospective } from './TaskWorkbenchRetrospective'
import type {
  TaskWorkbenchRetrospectiveFinding,
  TaskWorkbenchRetrospectiveRow,
  TaskWorkbenchRetrospectiveView,
  TaskWorkbenchView
} from './task-workbench-view'

/**
 * The retrospective face (README §7.14.1, §7.14.4; issue #124).
 *
 * What this file owns: each of the six states renders a fact (never silence), a
 * `partial` verdict never prints without its gap count, the detail lists the
 * closed fields read-only, and `not_applied` means there is no Apply / file-an-
 * issue / edit action in the face. Copy is not asserted where the catalogs own
 * it: the state is read from `data-wb-state` and the figures from `data-wb-*`,
 * so a translator editing a word cannot fail a behaviour test.
 */

afterEach(() => cleanup())

function row(
  overrides: Partial<TaskWorkbenchRetrospectiveRow> = {}
): TaskWorkbenchRetrospectiveRow {
  return {
    key: 'line:1',
    state: 'ok',
    generatedAt: '2026-12-01T06:00:00Z',
    recordedAt: '2026-12-01T06:01:00Z',
    attempt: 'attempt-1',
    verdict: 'partial',
    findingsCount: 2,
    highestSeverity: 'high',
    gapsCount: 2,
    gaps: [
      'git_activity_outside_sessions · two commits landed outside a session',
      'ledger_alignment · ledger alignment not verified'
    ],
    reasons: [],
    findings: [
      finding(),
      finding({
        severity: 'medium',
        waste: { kind: 'impact', impact: 'exit codes are absent', basis: 'method.md §4' }
      })
    ],
    ...overrides
  }
}

function finding(
  overrides: Partial<TaskWorkbenchRetrospectiveFinding> = {}
): TaskWorkbenchRetrospectiveFinding {
  return {
    severity: 'high',
    dimension: 'system_defect',
    category: 'observability_gap',
    title: 'bare sync stalls the read-back check',
    rootCause: 'the brief never forbade a global sync',
    waste: { kind: 'time', turns: 3, wallSeconds: 240 },
    proposal: {
      targetPath: 'swarm/AGENTS.md',
      changeSummary: 'say read-back is read-only',
      verificationMetric: 'bare sync calls: 0'
    },
    evidencePointers: ['pi · S-1 · 2–4 · 0123456789ab'],
    ...overrides
  }
}

function retrospective(
  overrides: Partial<TaskWorkbenchRetrospectiveView> = {}
): TaskWorkbenchRetrospectiveView {
  return {
    state: 'archived',
    answer: 'archived: 1 report(s) for issue #124',
    rows: [row()],
    noneReasons: [],
    skippedLines: [],
    tailIncomplete: false,
    ...overrides
  }
}

function view(retro: TaskWorkbenchRetrospectiveView): TaskWorkbenchView {
  return {
    identity: { kind: 'workspace', primaryWorktreeId: 'wt-fixture' },
    title: 'Fix the flaky checkout',
    defaultWorkspace: { workspaceId: '', source: 'none' },
    agents: [],
    workspaces: [],
    spend: { kind: 'unavailable', reason: 'disabled' },
    retrospective: retro
  }
}

function renderFace(retro: TaskWorkbenchRetrospectiveView): void {
  render(<TaskWorkbenchRetrospective view={view(retro)} />)
}

describe('the six states each state one fact', () => {
  it('renders nothing at all when the view carries no retrospective data', () => {
    const { identity, title, defaultWorkspace, agents, workspaces, spend } = view(retrospective())
    render(
      <TaskWorkbenchRetrospective
        view={{ identity, title, defaultWorkspace, agents, workspaces, spend }}
      />
    )

    expect(screen.queryByTestId('task-workbench-retrospective')).not.toBeInTheDocument()
  })

  it('renders archived attempts with the attempt count in the heading', () => {
    renderFace(retrospective({ rows: [row({ key: 'line:3' }), row({ key: 'line:7' })] }))

    expect(screen.getByTestId('task-workbench-retrospective-state')).toHaveAttribute(
      'data-wb-state',
      'archived'
    )
    expect(screen.getAllByTestId('task-workbench-retrospective-row')).toHaveLength(2)
  })

  it('prints one attempt as "Attempts 1", never as "1 attempts"', () => {
    renderFace(retrospective())

    const face = screen.getByTestId('task-workbench-retrospective')
    expect(face).toHaveTextContent('Attempts 1')
    expect(face.textContent ?? '').not.toMatch(/\b1 attempts\b/)
  })

  it('renders unverified with no attempt count and no finding rows', () => {
    renderFace(
      retrospective({
        state: 'unverified',
        answer: 'unverified (report_sha256_mismatch)',
        rows: [
          row({
            state: 'mismatch',
            verdict: null,
            findingsCount: null,
            gapsCount: null,
            highestSeverity: null,
            findings: [],
            reasons: ['report_sha256_mismatch']
          })
        ]
      })
    )

    expect(screen.getByTestId('task-workbench-retrospective-state')).toHaveAttribute(
      'data-wb-state',
      'unverified'
    )
    expect(screen.queryByTestId('task-workbench-retrospective-row-verdict')).not.toBeInTheDocument()
    expect(
      screen.queryByTestId('task-workbench-retrospective-row-findings-count')
    ).not.toBeInTheDocument()
  })

  it('renders an explicit none with the recorded reason verbatim', () => {
    renderFace(
      retrospective({
        state: 'none',
        answer: 'none (single-mode run: no session windows)',
        rows: [],
        noneReasons: ['single-mode run: no session windows']
      })
    )

    const line = screen.getByTestId('task-workbench-retrospective-state')
    expect(line).toHaveAttribute('data-wb-state', 'none')
    expect(line).toHaveTextContent('single-mode run: no session windows')
  })

  it('renders disabled as a state with no rows', () => {
    renderFace(
      retrospective({
        state: 'disabled',
        answer: 'archive root not configured (ORCA_RETROSPECTIVE_ARCHIVE_ROOT)',
        rows: []
      })
    )

    expect(screen.getByTestId('task-workbench-retrospective-state')).toHaveAttribute(
      'data-wb-state',
      'disabled'
    )
    expect(screen.queryByTestId('task-workbench-retrospective-row')).not.toBeInTheDocument()
  })

  it('renders the remote host state without pretending it read the archive', () => {
    renderFace(
      retrospective({
        state: 'remote',
        answer: 'the report is on the execution host',
        rows: []
      })
    )

    expect(screen.getByTestId('task-workbench-retrospective-state')).toHaveAttribute(
      'data-wb-state',
      'remote'
    )
  })

  it('renders never-run as a fact, never as "no findings"', () => {
    renderFace(
      retrospective({
        state: 'unknown',
        answer: 'unknown (no retrospective report registered for issue #124)',
        rows: []
      })
    )

    expect(screen.getByTestId('task-workbench-retrospective-state')).toHaveAttribute(
      'data-wb-state',
      'unknown'
    )
    expect(screen.getByTestId('task-workbench-retrospective')).toBeInTheDocument()
    expect(screen.queryByTestId('task-workbench-retrospective-row')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-workbench-retrospective-finding')).not.toBeInTheDocument()
    expect(screen.queryByText(/no findings|没有发现问题|无发现/i)).not.toBeInTheDocument()
  })
})

describe('row facts', () => {
  it('states generation time, verdict, finding count and highest severity', () => {
    renderFace(retrospective())

    const attempt = screen.getByTestId('task-workbench-retrospective-row')
    expect(attempt).toHaveAttribute('data-wb-line', 'line:1')
    expect(within(attempt).getByText('2026-12-01T06:00:00Z')).toBeInTheDocument()
    expect(within(attempt).getByTestId('task-workbench-retrospective-row-verdict')).toHaveAttribute(
      'data-wb-value',
      'partial'
    )
    expect(
      within(attempt).getByTestId('task-workbench-retrospective-row-findings-count')
    ).toHaveAttribute('data-wb-value', '2')
    expect(
      within(attempt).getByTestId('task-workbench-retrospective-row-severity')
    ).toHaveAttribute('data-wb-value', 'high')
  })

  it('prints the gap count beside a partial verdict', () => {
    renderFace(retrospective())

    expect(screen.getByTestId('task-workbench-retrospective-gaps')).toHaveAttribute(
      'data-wb-value',
      '2'
    )
  })

  it('prints no gap figure when the report carried no gaps list', () => {
    renderFace(retrospective({ rows: [row({ gapsCount: null })] }))

    expect(screen.queryByTestId('task-workbench-retrospective-gaps')).not.toBeInTheDocument()
  })

  it('prints an unknown finding count as a word, not as 0', () => {
    renderFace(
      retrospective({ rows: [row({ findingsCount: null, highestSeverity: null, findings: [] })] })
    )

    const count = screen.getByTestId('task-workbench-retrospective-row-findings-count')
    expect(count).toHaveAttribute('data-wb-value', 'unknown')
    expect(count).not.toHaveTextContent('0')
  })

  it('keeps a mismatch row with its recorded identity and reason', () => {
    renderFace(
      retrospective({
        state: 'unverified',
        rows: [
          row({
            state: 'mismatch',
            verdict: null,
            findingsCount: null,
            gapsCount: null,
            highestSeverity: null,
            findings: [],
            reasons: ['report_sha256_mismatch']
          })
        ]
      })
    )

    const attempt = screen.getByTestId('task-workbench-retrospective-row')
    expect(attempt).toHaveAttribute('data-wb-row-state', 'mismatch')
    expect(attempt).toHaveTextContent('report_sha256_mismatch')
    expect(within(attempt).getByText('attempt-1')).toBeInTheDocument()
    expect(within(attempt).getByText('2026-12-01T06:00:00Z')).toBeInTheDocument()
  })

  it('names skipped index lines and a torn tail', () => {
    renderFace(
      retrospective({ state: 'unverified', rows: [], skippedLines: [4, 9], tailIncomplete: true })
    )

    expect(screen.getByTestId('task-workbench-retrospective-skipped')).toHaveTextContent('4, 9')
    expect(screen.getByTestId('task-workbench-retrospective-tail-incomplete')).toBeInTheDocument()
  })
})

describe('detail: the closed field set, read-only', () => {
  function openDetail(): HTMLElement {
    fireEvent.click(screen.getByTestId('task-workbench-retrospective-detail-toggle'))
    return screen.getByTestId('task-workbench-retrospective-detail')
  }

  it('starts folded and lists one block per finding once opened', () => {
    renderFace(retrospective())
    expect(screen.queryByTestId('task-workbench-retrospective-detail')).not.toBeInTheDocument()

    const detail = openDetail()
    expect(within(detail).getAllByTestId('task-workbench-retrospective-finding')).toHaveLength(2)
  })

  it('lists every gap the report stated, verbatim, above the findings', () => {
    renderFace(retrospective())

    const detail = openDetail()
    const gaps = within(detail).getAllByTestId('task-workbench-retrospective-detail-gap')
    expect(gaps.map((gap) => gap.textContent)).toEqual([
      'git_activity_outside_sessions · two commits landed outside a session',
      'ledger_alignment · ledger alignment not verified'
    ])
  })

  it('opens the detail for a row that states gaps and no findings', () => {
    // `partial` can be all gaps: gating the control on findings would hide the
    // only text the report stated (§7.14.3).
    renderFace(
      retrospective({
        rows: [
          row({
            verdict: 'partial',
            findings: [],
            findingsCount: 0,
            highestSeverity: null,
            gapsCount: 1,
            gaps: ['git_activity_outside_sessions · two commits landed outside a session']
          })
        ]
      })
    )

    const detail = openDetail()
    expect(within(detail).getAllByTestId('task-workbench-retrospective-detail-gap')).toHaveLength(1)
    expect(
      within(detail).queryByTestId('task-workbench-retrospective-finding')
    ).not.toBeInTheDocument()
  })

  it('states severity, dimension, category, title and root cause', () => {
    renderFace(retrospective())
    const detail = openDetail()
    const [first] = within(detail).getAllByTestId('task-workbench-retrospective-finding')

    expect(
      within(first).getByTestId('task-workbench-retrospective-finding-severity')
    ).toHaveAttribute('data-wb-value', 'high')
    expect(
      within(first).getByTestId('task-workbench-retrospective-finding-dimension')
    ).toHaveAttribute('data-wb-value', 'system_defect')
    expect(
      within(first).getByTestId('task-workbench-retrospective-finding-category')
    ).toHaveAttribute('data-wb-value', 'observability_gap')
    expect(
      within(first).getByTestId('task-workbench-retrospective-finding-title')
    ).toHaveTextContent('bare sync stalls the read-back check')
    expect(
      within(first).getByTestId('task-workbench-retrospective-finding-root-cause')
    ).toHaveTextContent('the brief never forbade a global sync')
  })

  it('states a timed cost in turns and seconds', () => {
    renderFace(retrospective())
    const detail = openDetail()
    const [first] = within(detail).getAllByTestId('task-workbench-retrospective-finding')
    const waste = within(first).getByTestId('task-workbench-retrospective-finding-waste')

    expect(waste).toHaveAttribute('data-wb-waste-kind', 'time')
    expect(waste).toHaveAttribute('data-wb-turns', '3')
    expect(waste).toHaveAttribute('data-wb-wall-seconds', '240')
  })

  it('states an untimed cost as impact + basis and never as 0 seconds', () => {
    renderFace(retrospective())
    const detail = openDetail()
    const [, second] = within(detail).getAllByTestId('task-workbench-retrospective-finding')
    const waste = within(second).getByTestId('task-workbench-retrospective-finding-waste')

    expect(waste).toHaveAttribute('data-wb-waste-kind', 'impact')
    expect(waste).toHaveTextContent('exit codes are absent')
    expect(waste).toHaveTextContent('method.md §4')
    expect(waste.querySelector('[data-wb-wall-seconds]')).toBeNull()
    expect(waste.textContent ?? '').not.toMatch(/0\s*s\b/)
  })

  it('prints the proposal as three read-only parts with no action', () => {
    renderFace(retrospective())
    const detail = openDetail()
    const [first] = within(detail).getAllByTestId('task-workbench-retrospective-finding')
    const proposal = within(first).getByTestId('task-workbench-retrospective-finding-proposal')

    expect(proposal).toHaveTextContent('swarm/AGENTS.md')
    expect(proposal).toHaveTextContent('say read-back is read-only')
    expect(proposal).toHaveTextContent('bare sync calls: 0')
    expect(within(proposal).queryByRole('button')).not.toBeInTheDocument()
  })

  it('prints evidence pointers as text and never as a link', () => {
    renderFace(retrospective())
    const detail = openDetail()
    const [first] = within(detail).getAllByTestId('task-workbench-retrospective-finding')
    const evidence = within(first).getByTestId('task-workbench-retrospective-finding-evidence')

    expect(evidence).toHaveTextContent('pi · S-1 · 2–4 · 0123456789ab')
    expect(within(evidence).queryByRole('link')).not.toBeInTheDocument()
  })

  it('offers no Apply, file-an-issue or edit action anywhere in the face', () => {
    renderFace(retrospective())
    const detail = openDetail()

    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveAttribute('data-testid', 'task-workbench-retrospective-detail-toggle')
    for (const pattern of [/apply/i, /create issue/i, /file issue/i, /open issue/i, /edit/i]) {
      expect(within(detail).queryByText(pattern)).not.toBeInTheDocument()
    }
  })
})
