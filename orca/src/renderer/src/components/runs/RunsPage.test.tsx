// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { RunsPageView, type RunsPageDeps } from './RunsPage'
import type { PeerTrialStatusResult } from '../../../../shared/peer-trial'
import type { PeerLaunchReceiptRecord } from '../../../../shared/peer-launch-receipts'
import type { WorkerListRowWire } from '@/lib/runs-wire-types'

const RECEIPT: PeerLaunchReceiptRecord = {
  launchId: 'launch-1',
  planSha256: 'a'.repeat(64),
  trialId: 'trial-team4-w4',
  workingDir: '/srv/trial',
  archiveDir: '/srv/trial-archive',
  peers: 4,
  runs: 1,
  worktrees: 4,
  workerLimit: 4,
  boardEnabled: true,
  evaluator: null,
  acceptedAt: '2026-01-01T00:00:00Z',
  profileId: 'public-fixture'
}

function status(overrides: Partial<PeerTrialStatusResult> = {}): PeerTrialStatusResult {
  return {
    schemaVersion: 1,
    launchId: 'launch-1',
    state: 'running',
    planSha256: 'a'.repeat(64),
    projection: {
      launch: { state: 'accepted', source: 'native_bridge', observedAt: '2026-01-01T00:00:00Z' },
      scheduler: { state: 'running', source: 'native_process', observedAt: '2026-01-01T00:01:00Z' },
      stop: { state: 'none', source: 'native_bridge', observedAt: null },
      trial: { state: 'running', source: 'runner_journal', observedAt: '2026-01-01T00:01:00Z' }
    },
    counts: {
      peers: 4,
      runs: 1,
      worktrees: 4,
      workerLimit: 4,
      controllerLimit: 2,
      controllerCapacity: 1,
      source: 'plan',
      observedAt: '2026-01-01T00:00:00Z'
    },
    gaps: [],
    overview: {
      schemaVersion: 1,
      membersObservedAt: '2026-01-01T00:01:00Z',
      members: [
        {
          memberId: 'peer-1',
          group: 'team-a',
          order: 0,
          slotId: 'slot-00',
          runId: 'run-1',
          dispatchId: 'dispatch-1',
          dispatchState: 'started',
          launch: null,
          controllerTerminal: 'term-controller',
          controllerPhase: 'running',
          worktree: '/srv/worktrees/peer-1',
          worktreeSelector: 'path:/srv/worktrees/peer-1',
          head: null,
          diffSha256: null,
          diff: null,
          usage: null,
          release: null,
          gaps: []
        }
      ],
      activity: {
        source: 'runner_journal',
        totalRecords: 1,
        truncated: false,
        records: [
          {
            seq: 1,
            observedAt: '2026-01-01T00:01:00Z',
            state: 'running',
            event: 'worker_started',
            memberId: 'peer-1',
            slotId: 'slot-00',
            reason: null
          }
        ]
      },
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
      },
      gaps: []
    },
    ...overrides
  }
}

function workerRow(): WorkerListRowWire {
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
    }
  }
}

function deps(overrides: Partial<RunsPageDeps> = {}): RunsPageDeps {
  return {
    hostLabel: 'local execution host',
    receipts: [RECEIPT],
    callRunList: async () => ({
      runs: [{ id: 'run-1', objective: 'Optimise the parser.', created_at: '2026-01-01T00:00:00Z' }]
    }),
    callWorkerList: async () => ({ workers: [workerRow()] }),
    callBoardInspect: async () => ({
      counts: {
        postCount: 0,
        bodyBytesTotal: 0,
        accessCount: 0,
        accessBytesTotal: 0,
        revision: 1,
        closedAt: null
      },
      page: { posts: [], nextSince: 0, hasMore: false, highWater: 0 }
    }),
    callPeerStatus: async () => status(),
    callPeerStop: async () => ({ ok: true }),
    subscribeBoardRevision: () => () => {},
    openTerminal: () => {},
    closePage: () => {},
    ...overrides
  }
}

async function renderPage(pageDeps: RunsPageDeps): Promise<HTMLDivElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    createRoot(container).render(
      <TooltipProvider>
        <RunsPageView {...pageDeps} />
      </TooltipProvider>
    )
  })
  return container
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('RunsPageView', () => {
  it('shows the trial projection with its counts and observed sources', async () => {
    const container = await renderPage(deps())
    const panel = container.querySelector('[data-peer-trial-panel="launch-1"]')
    expect(panel?.textContent).toContain('Running')
    expect(panel?.textContent).toContain('trial-team4-w4')
    expect(panel?.textContent).toContain('Controllers')
    expect(panel?.textContent).toContain('journal runner_journal')
    expect(panel?.textContent).toContain('scheduler running')
    expect(container.textContent).toContain('Optimise the parser.')
    // D7: the same projection renders the trial's Overview, including the activity tail.
    expect(container.textContent).toContain('Peer workers (1)')
    expect(container.querySelector('[data-peer-member="peer-1"]')).not.toBeNull()
    expect(container.textContent).toContain('worker_started · peer-1')
  })

  it('says there is no trial yet instead of showing an empty projection', async () => {
    const container = await renderPage(deps({ receipts: [] }))
    expect(container.querySelector('[data-runs-empty-trials]')?.textContent).toContain(
      'No Peer trial has been launched from this device yet'
    )
    expect(container.querySelector('[data-peer-trial-panel]')).toBeNull()
  })

  it('renders the Workers tab from the fleet projection and its terminal link', async () => {
    const opened: string[] = []
    const container = await renderPage(deps({ openTerminal: (handle) => opened.push(handle) }))
    const run = container.querySelector('[data-runs-catalogue] button') as HTMLButtonElement
    await act(async () => {
      run.click()
    })
    expect(container.querySelector('[data-worker-dispatch="dispatch-1"]')).not.toBeNull()
    expect(container.querySelector('[data-worker-liveness="live"]')).not.toBeNull()
    expect(container.querySelector('[data-run-stop-unavailable]')?.textContent).toContain(
      'Per-Run stop is unavailable'
    )
    const terminal = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Terminal'
    ) as HTMLButtonElement
    await act(async () => {
      terminal.click()
    })
    expect(opened).toEqual(['term-1'])
  })

  it('switches to the Board tab and says Board OFF would not be an empty Board', async () => {
    const container = await renderPage(
      deps({
        callBoardInspect: async () => {
          throw Object.assign(new Error('disabled'), { code: 'board_disabled' })
        }
      })
    )
    const run = container.querySelector('[data-runs-catalogue] button') as HTMLButtonElement
    await act(async () => {
      run.click()
    })
    const boardTab = [...container.querySelectorAll('[role="tab"]')].find(
      (tab) => tab.textContent === 'Board'
    ) as HTMLButtonElement
    await act(async () => {
      boardTab.click()
    })
    expect(container.querySelector('[data-run-board-panel="run-1"]')?.textContent).toContain(
      'no shared Board'
    )
  })

  it('reports a catalogue read failure without inventing Runs', async () => {
    const container = await renderPage(
      deps({
        callRunList: async () => {
          throw new Error('host unreachable')
        }
      })
    )
    expect(container.textContent).toContain('Could not read Runs')
    expect(container.textContent).toContain('host unreachable')
  })

  it('keeps an unknown trial state unknown rather than zero or finished', async () => {
    const container = await renderPage(
      deps({
        callPeerStatus: async () =>
          status({
            state: 'unknown',
            projection: {
              launch: { state: 'accepted', source: 'native_bridge', observedAt: null as never },
              scheduler: { state: 'unknown', source: 'native_process', observedAt: '' },
              stop: { state: 'none', source: 'native_bridge', observedAt: null },
              trial: { state: 'unknown', source: 'unknown', observedAt: null }
            }
          })
      })
    )
    const panel = container.querySelector('[data-peer-trial-panel="launch-1"]')
    expect(panel?.getAttribute('data-peer-trial-tone')).toBe('unknown')
    expect(panel?.textContent).toContain('Unknown')
    expect(panel?.textContent).not.toContain('Archived')
  })

  it('requests a stop with a reason and keeps it at stop_requested', async () => {
    const reasons: string[] = []
    const container = await renderPage(
      deps({
        callPeerStop: async (_launchId, reason) => {
          reasons.push(reason)
          return { ok: true }
        }
      })
    )
    const stop = container.querySelector('[data-peer-trial-stop="request"]') as HTMLButtonElement
    await act(async () => {
      stop.click()
    })
    const input = container.querySelector(
      'input[aria-label="Reason for stopping this trial"]'
    ) as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, 'deadline reached')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const confirm = container.querySelector('[data-peer-trial-stop="confirm"]') as HTMLButtonElement
    await act(async () => {
      confirm.click()
    })
    expect(reasons).toEqual(['deadline reached'])
    expect(container.querySelector('[data-peer-trial-stop-message]')?.textContent).toContain(
      'Stop accepted'
    )
    expect(container.querySelector('[data-peer-trial-stop-message]')?.textContent).toContain(
      'quiescence has to be observed'
    )
  })

  it('does not let an empty reason become a stop request', async () => {
    const done = vi.fn()
    const container = await renderPage(deps({ callPeerStop: done }))
    const stop = container.querySelector('[data-peer-trial-stop="request"]') as HTMLButtonElement
    await act(async () => {
      stop.click()
    })
    const confirm = container.querySelector('[data-peer-trial-stop="confirm"]') as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    await act(async () => {
      confirm.click()
    })
    expect(done).not.toHaveBeenCalled()
  })
})
