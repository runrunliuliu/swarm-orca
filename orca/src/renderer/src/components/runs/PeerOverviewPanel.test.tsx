// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  PeerOverviewPanel
} from './PeerOverviewPanel'
import type {
  PeerTrialEvaluation,
  PeerTrialMemberRow,
  PeerTrialOverview,
  PeerTrialSubmission
} from '../../../../shared/peer-trial'
import type { WorkerListRowWire } from '@/lib/runs-wire-types'

/**
 * The full Overview's rendered rules (D7): what it shows, and — more important — what it refuses to
 * show. A missing diff, a missing usage counter, an absent evaluation projection and a lost fleet
 * read are each distinct states, and none of them is rendered as `0` or as an empty trend.
 */

const MEMBER: PeerTrialMemberRow = {
  memberId: 'peer-1',
  group: 'team-a',
  order: 0,
  slotId: 'slot-00',
  runId: 'run-1',
  dispatchId: 'dispatch-1',
  dispatchState: 'started',
  launch: {
    requested: { agent: 'trae', model: 'gpt-5.4' },
    effective: { agent: 'trae', model: 'gpt-5.4' }
  },
  controllerTerminal: 'term-controller',
  controllerPhase: 'running',
  worktree: '/srv/worktrees/peer-1',
  worktreeSelector: 'path:/srv/worktrees/peer-1',
  head: 'f'.repeat(40),
  diffSha256: '1'.repeat(64),
  diff: {
    source: 'git',
    observedAt: '2026-01-01T00:02:00.000Z',
    filesChanged: 2,
    trackedFiles: 2,
    untrackedFiles: 0,
    insertions: 12,
    deletions: 3,
    binaryFiles: 0,
    files: [
      { path: 'src/kernel.py', insertions: 10, deletions: 2 },
      { path: 'src/extra.py', insertions: 2, deletions: 1 }
    ],
    truncated: false
  },
  usage: {
    final: false,
    coverage: 'unknown',
    state: 'unavailable',
    tokens: null,
    source: 'worker_usage_preserve',
    observedAt: null,
    gaps: ['usage_source_unavailable']
  },
  release: null,
  gaps: []
}

const UNREACHED: PeerTrialMemberRow = {
  ...MEMBER,
  memberId: 'peer-2',
  order: 1,
  slotId: null,
  runId: null,
  dispatchId: null,
  dispatchState: null,
  controllerTerminal: null,
  controllerPhase: null,
  worktree: null,
  diff: null,
  usage: null,
  gaps: [{ code: 'worker_stop_unproven', memberId: 'peer-2' }]
}

function submission(overrides: Partial<PeerTrialSubmission> = {}): PeerTrialSubmission {
  return {
    submissionId: 'sub-1',
    memberId: 'peer-1',
    requestId: 'req-1',
    state: 'finished',
    acceptedAt: '2026-01-01T00:10:00.000Z',
    finishedAt: '2026-01-01T00:11:00.000Z',
    outcome: 'valid',
    score: 1.5,
    reason: null,
    candidateSha256: 'a'.repeat(64),
    eligible: true,
    late: false,
    ...overrides
  }
}

function evaluation(overrides: Partial<PeerTrialEvaluation> = {}): PeerTrialEvaluation {
  return {
    configured: true,
    source: 'runner_projection',
    observedAt: '2026-01-01T00:12:00.000Z',
    adapter: { adapter: 'mls-bench', version: 1, configSha256: 'b'.repeat(64) },
    rule: { direction: 'maximize', tieBreak: ['earliestAccepted', 'candidateSha256'] },
    submissions: [
      submission(),
      submission({
        submissionId: 'sub-2',
        score: 2.5,
        finishedAt: '2026-01-01T00:20:00.000Z'
      })
    ],
    counts: { submissions: 2, finished: 2, eligible: 2 },
    best: { submissionId: 'sub-2', memberId: 'peer-1', score: 2.5, source: 'declared_rule' },
    perMember: [
      {
        memberId: 'peer-1',
        submissionId: 'sub-2',
        score: 2.5,
        acceptedAt: '2026-01-01T00:19:00.000Z',
        finishedAt: '2026-01-01T00:20:00.000Z'
      }
    ],
    selection: null,
    hidden: { recorded: false },
    gaps: [],
    ...overrides
  }
}

function overview(overrides: Partial<PeerTrialOverview> = {}): PeerTrialOverview {
  return {
    schemaVersion: 1,
    members: [MEMBER, UNREACHED],
    membersObservedAt: '2026-01-01T00:02:00.000Z',
    activity: {
      source: 'runner_journal',
      totalRecords: 3,
      truncated: false,
      records: [
        {
          seq: 1,
          observedAt: '2026-01-01T00:00:01.000Z',
          state: 'prepared',
          event: 'trial_prepared',
          memberId: null,
          slotId: null,
          reason: null
        },
        {
          seq: 2,
          observedAt: '2026-01-01T00:00:02.000Z',
          state: 'running',
          event: 'worker_started',
          memberId: 'peer-1',
          slotId: 'slot-00',
          reason: null
        }
      ]
    },
    evaluation: evaluation(),
    gaps: [],
    ...overrides
  }
}

function workerRow(overrides: Partial<WorkerListRowWire> = {}): WorkerListRowWire {
  return {
    dispatchId: 'dispatch-1',
    taskId: 'task-1',
    runId: 'run-1',
    workerState: 'running',
    dispatchStatus: 'dispatched',
    agentTerminalHandle: 'term-1',
    terminalState: 'active',
    resource: null,
    projection: {
      id: 'dispatch-1',
      dispatchId: 'dispatch-1',
      taskId: 'task-1',
      runId: 'run-1',
      role: 'worker',
      parent: null,
      provider: null,
      host: { kind: 'local', id: 'local' },
      workspace: null,
      stage: { worker: 'running', dispatch: 'dispatched', detail: null, activity: 'working' },
      outcome: 'in_progress',
      liveness: { verdict: 'live', observedAt: 1, source: 'agent_status' },
      evidence: { durable: true, liveStatus: 'fresh', lastObservedAt: 1 },
      resource: { state: 'absent', reason: 'not_materialized' },
      nextAction: { kind: 'none', argv: [] },
      attention: { categories: [], requiresAction: false }
    },
    ...overrides
  }
}

async function render(
  panelOverview: PeerTrialOverview | null,
  options: {
    callWorkerList?: (args: { run: string; limit?: number }) => Promise<{
      workers: WorkerListRowWire[]
    }>
    statusFailure?: string | null
    openTerminal?: (handle: string) => void
  } = {}
): Promise<HTMLDivElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const callWorkerList =
    options.callWorkerList ?? (async () => ({ workers: [workerRow()] }))
  await act(async () => {
    createRoot(container).render(
      <TooltipProvider>
        <PeerOverviewPanel
          launchId="launch-1"
          overview={panelOverview}
          statusFailure={options.statusFailure ?? null}
          callWorkerList={callWorkerList}
          openTerminal={options.openTerminal ?? (() => {})}
        />
      </TooltipProvider>
    )
  })
  return container
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('PeerOverviewPanel', () => {
  it('renders one card per planned member with its own source facts', async () => {
    const container = await render(overview())
    const cards = container.querySelectorAll('[data-peer-member]')
    expect(cards).toHaveLength(2)
    const first = container.querySelector('[data-peer-member="peer-1"]')
    expect(first?.textContent).toContain('Worker dispatched')
    expect(first?.textContent).toContain('run run-1')
    expect(first?.textContent).toContain('dispatch dispatch-1')
    expect(first?.textContent).toContain('worktree peer-1')
    expect(first?.textContent).toContain('2 files · +12 · −3')
    expect(first?.textContent).toContain('tokens not reported · coverage unknown · pre-release')
    expect(first?.getAttribute('data-peer-member-tone')).toBe('live')
  })

  it('keeps an unreached member unknown instead of rendering zeros', async () => {
    const container = await render(overview())
    const second = container.querySelector('[data-peer-member="peer-2"]')
    expect(second?.getAttribute('data-peer-member-tone')).toBe('unknown')
    expect(second?.textContent).toContain('Not started yet')
    expect(second?.textContent).toContain('no dispatch reported')
    expect(second?.textContent).toContain('diff not read')
    expect(second?.textContent).toContain('usage not captured yet')
    expect(second?.textContent).toContain('may still be alive')
  })

  it('jumps to the Worker terminal header the fleet row names', async () => {
    const opened: string[] = []
    const container = await render(overview(), {
      openTerminal: (handle) => opened.push(handle)
    })
    const button = container.querySelector<HTMLButtonElement>(
      '[data-peer-member-terminal="peer-1"]'
    )
    expect(button).not.toBeNull()
    await act(async () => {
      button?.click()
    })
    expect(opened).toEqual(['term-1'])
    // No fleet row for the unreached member, so there is no jump target at all.
    expect(container.querySelector('[data-peer-member-terminal="peer-2"]')).toBeNull()
  })

  it('shows the activity tail newest first and says when it is bounded', async () => {
    const container = await render(
      overview({
        activity: {
          source: 'runner_journal',
          totalRecords: 80,
          truncated: true,
          records: overview().activity!.records
        }
      })
    )
    const rows = container.querySelectorAll('[data-peer-activity-seq]')
    expect(rows).toHaveLength(2)
    expect(rows[0].getAttribute('data-peer-activity-seq')).toBe('2')
    expect(container.textContent).toContain('worker_started · peer-1')
    expect(container.textContent).toContain('Bounded tail of 80 journal records')
  })

  it('renders the evaluator records, best candidate and the score plot', async () => {
    const container = await render(overview())
    expect(container.querySelector('[data-peer-evaluation-best]')?.textContent).toContain(
      'sub-2 · peer-1 · 2.5 · declared rule'
    )
    const plot = container.querySelector('[data-peer-score-plot] svg')
    expect(plot?.getAttribute('aria-label')).toContain('maximize is better')
    const rows = container.querySelectorAll('[data-peer-submission]')
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toContain('peer-1')
    // The member best marker follows the projection's own per-member decision, not row order.
    expect(rows[1].textContent).toContain('member best')
    expect(rows[0].textContent).not.toContain('member best')
  })

  it('hides the whole evaluation section when no evaluator is configured', async () => {
    const container = await render(
      overview({
        evaluation: {
          configured: false,
          source: 'absent',
          observedAt: null,
          adapter: null,
          rule: null,
          submissions: [],
          counts: null,
          best: null,
          perMember: [],
          selection: null,
          hidden: { recorded: false },
          gaps: []
        }
      })
    )
    expect(container.querySelector('[data-peer-evaluation]')).toBeNull()
    expect(container.textContent).not.toContain('Best candidate')
  })

  it('names an absent evaluation projection instead of plotting zeros', async () => {
    const container = await render(
      overview({ evaluation: evaluation({ source: 'absent', counts: null, submissions: [] }) })
    )
    expect(container.textContent).toContain('no evaluation projection written yet')
    expect(container.textContent).toContain('Nothing is plotted rather than plotting zeros')
    expect(container.querySelector('[data-peer-score-plot]')).toBeNull()
  })

  it('treats a single finished score as one point, not a trend', async () => {
    const container = await render(
      overview({ evaluation: evaluation({ submissions: [submission()] }) })
    )
    expect(container.textContent).toContain('a single point is not a trend')
  })

  it('names a hidden score recording without showing the score', async () => {
    const container = await render(overview({ evaluation: evaluation({ hidden: { recorded: true } }) }))
    expect(container.textContent).toContain('hidden scores recorded')
    expect(container.textContent).not.toContain('7.5')
  })

  it('says the projection is stale when the host stopped answering', async () => {
    const container = await render(overview(), { statusFailure: 'socket closed' })
    expect(container.textContent).toContain('may be stale')
    expect(container.textContent).toContain('socket closed')
  })

  it('says a lost fleet read is a read failure, not an exit', async () => {
    const container = await render(overview(), {
      callWorkerList: async () => {
        throw new Error('fleet unavailable')
      }
    })
    expect(container.textContent).toContain('Worker liveness could not be re-read')
    // The Runner's own member facts are still shown.
    expect(container.textContent).toContain('Worker dispatched')
  })

  it('renders the absent-projection state before the first poll answers', async () => {
    const container = await render(null)
    expect(container.textContent).toContain('Reading the trial projection')
  })
})
