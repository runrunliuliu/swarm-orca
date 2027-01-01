// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { RunsPageView, type RunsPageDeps } from './RunsPage'
import type { PeerTrialStatusResult, PeerTrialSummary } from '../../../../shared/peer-trial'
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

function hostSummary(overrides: Partial<PeerTrialSummary> = {}): PeerTrialSummary {
  return {
    launchId: 'launch-host',
    planSha256: 'b'.repeat(64),
    trialId: 'trial-host',
    state: 'accepted',
    counts: {
      peers: 3,
      runs: 1,
      worktrees: 3,
      workerLimit: 2,
      controllerLimit: 1,
      controllerCapacity: 1
    },
    boardEnabled: false,
    evaluator: null,
    createdAt: '2026-01-02T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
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
    callPeerList: async () => ({ schemaVersion: 1, launches: [], nextCursor: null }),
    callPeerStop: async () => ({ ok: true }),
    subscribeBoardRevision: () => () => {},
    openTerminal: () => {},
    closePage: () => {},
    ...overrides
  }
}

let root: Root | null = null

async function renderPage(pageDeps: RunsPageDeps): Promise<HTMLDivElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <TooltipProvider>
        <RunsPageView {...pageDeps} />
      </TooltipProvider>
    )
  })
  return container
}

afterEach(() => {
  act(() => {
    root?.unmount()
  })
  root = null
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
      'No Peer trial is recorded on this execution host or this device yet'
    )
    expect(container.querySelector('[data-peer-trial-panel]')).toBeNull()
  })

  it('shows a host-listed trial that has no local receipt', async () => {
    const summary = hostSummary({ launchId: 'launch-cli', trialId: 'trial-from-cli' })
    const stopped: string[] = []
    const container = await renderPage(
      deps({
        receipts: [],
        callPeerStatus: async (launchId) => status({ launchId }),
        callPeerList: async () => ({ schemaVersion: 1, launches: [summary], nextCursor: null }),
        callPeerStop: async (launchId) => {
          stopped.push(launchId)
          return { ok: true }
        }
      })
    )
    expect(container.querySelector('[data-peer-trial-source="host_list"]')).not.toBeNull()
    const panel = container.querySelector('[data-peer-trial-panel="launch-cli"]')
    expect(panel?.textContent).toContain('trial-from-cli')
    expect(container.querySelector('[data-peer-overview="launch-cli"]')).not.toBeNull()
    // The server list carries no host path, so the panel says so instead of showing one.
    expect(panel?.textContent).toContain('working directory not reported by a host listing')

    // Stop routing only: the host-listed launch id reaches the stop call. The call is injected so
    // this test never addresses a scheduler or a real trial.
    const stop = panel?.querySelector('[data-peer-trial-stop="request"]') as HTMLButtonElement
    await act(async () => {
      stop.click()
    })
    const input = container.querySelector(
      'input[aria-label="Reason for stopping this trial"]'
    ) as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, 'verification only')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const confirm = container.querySelector(
      '[data-peer-trial-stop="confirm"]'
    ) as HTMLButtonElement
    await act(async () => {
      confirm.click()
    })
    expect(stopped).toEqual(['launch-cli'])
  })

  it('refreshes the host list and discovers a trial recorded after mount', async () => {
    // The transport is injected here; the real registered peerList boundary is covered by
    // peer-list.integration.test.ts. This test proves the mount/refresh UI consumes a page and
    // discovers a launch that was recorded after the first read.
    const first = hostSummary({ launchId: 'launch-a', trialId: 'trial-a' })
    const second = hostSummary({
      launchId: 'launch-b',
      trialId: 'trial-b',
      createdAt: '2026-01-03T00:00:00Z'
    })
    let calls = 0
    const container = await renderPage(
      deps({
        receipts: [],
        callPeerList: async () => {
          calls += 1
          return calls === 1
            ? { schemaVersion: 1, launches: [first], nextCursor: null }
            : { schemaVersion: 1, launches: [second, first], nextCursor: null }
        }
      })
    )
    expect(container.textContent).toContain('trial-a')
    expect(container.textContent).not.toContain('trial-b')

    const refresh = container.querySelector('[data-runs-trials-refresh]') as HTMLButtonElement
    await act(async () => {
      refresh.click()
    })
    expect(calls).toBe(2)
    expect(container.textContent).toContain('trial-b')
    expect(container.textContent).toContain('trial-a')
  })

  it('deduplicates a local receipt against the same host launch', async () => {
    const summary = hostSummary({
      launchId: 'launch-1',
      trialId: 'trial-team4-w4',
      counts: {
        peers: 4,
        runs: 1,
        worktrees: 4,
        workerLimit: 4,
        controllerLimit: 2,
        controllerCapacity: 1
      },
      boardEnabled: true
    })
    const container = await renderPage(
      deps({
        callPeerList: async () => ({ schemaVersion: 1, launches: [summary], nextCursor: null })
      })
    )
    expect(container.querySelectorAll('[data-peer-trial-source]')).toHaveLength(1)
    expect(container.querySelector('[data-peer-trial-source="local_receipt"]')).not.toBeNull()
    // The local receipt is the duplicate that keeps this device's approved directories.
    expect(
      container.querySelector('[data-peer-trial-panel="launch-1"]')?.textContent
    ).toContain('working /srv/trial')
  })

  it('continues the trial list with the cursor the host returned', async () => {
    const calls: { limit: number; cursor?: string }[] = []
    const first = hostSummary({ launchId: 'launch-a', trialId: 'trial-a' })
    const second = hostSummary({
      launchId: 'launch-b',
      trialId: 'trial-b',
      createdAt: '2026-01-01T00:00:00Z'
    })
    const container = await renderPage(
      deps({
        receipts: [],
        callPeerList: async (args) => {
          calls.push(args)
          return args.cursor
            ? { schemaVersion: 1, launches: [second], nextCursor: null }
            : { schemaVersion: 1, launches: [first], nextCursor: 'cursor-1' }
        }
      })
    )
    const more = container.querySelector('[data-runs-trials-more]') as HTMLButtonElement
    expect(more).not.toBeNull()
    await act(async () => {
      more.click()
    })
    expect(calls).toEqual([{ limit: 20 }, { limit: 20, cursor: 'cursor-1' }])
    expect(container.querySelectorAll('[data-peer-trial-source="host_list"]')).toHaveLength(2)
    expect(container.textContent).toContain('trial-b')
  })

  it('keeps local receipts when the host cannot list its own trials', async () => {
    const container = await renderPage(
      deps({
        callPeerList: async () => {
          throw new Error('host unreachable')
        }
      })
    )
    expect(container.querySelector('[data-runs-trials-failed]')?.textContent).toContain(
      'host unreachable'
    )
    expect(container.querySelector('[data-peer-trial-panel="launch-1"]')).not.toBeNull()
  })

  it('does not let an empty host list replace a local receipt', async () => {
    const container = await renderPage(deps({ receipts: [RECEIPT] }))
    expect(container.querySelector('[data-runs-empty-trials]')).toBeNull()
    expect(container.querySelector('[data-peer-trial-source="local_receipt"]')).not.toBeNull()
  })

  it('renders the Workers tab from the fleet projection and its terminal link', async () => {
    const opened: string[] = []
    const container = await renderPage(deps({ openTerminal: (handle) => opened.push(handle) }))
    const run = container.querySelector('[data-runs-catalogue] button') as HTMLButtonElement
    await act(async () => {
      run.click()
    })
    // The Run detail opens on the Board (design §2); Workers stays an explicit tab.
    const workersTab = container.querySelector<HTMLElement>('[data-runs-tab="workers"]')
    if (!workersTab) {
      throw new Error('missing workers tab')
    }
    await act(async () => {
      workersTab.click()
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

  it('opens the selected Run on its Board and is explicit that OFF is not an empty Board', async () => {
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
    expect(container.querySelector('[data-runs-tabpanel="board"]')).not.toBeNull()
    expect(container.querySelector('[data-run-board-panel="run-1"]')?.textContent).toContain(
      'no shared Board'
    )
    // Configuration is a state, not trial data borrowed for a Run, and never a destructive error.
    expect(
      container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')
    ).toBe('disabled')
    expect(container.querySelector('[data-run-board-empty]')).toBeNull()
    expect(
      container.querySelector('[data-runs-run-board-state]')?.getAttribute('data-runs-run-board-state')
    ).toBe('disabled')
  })

  it('shows — for a Run whose Board was not observed instead of a zero or OFF', async () => {
    const container = await renderPage(
      deps({
        callRunList: async () => ({
          runs: [
            { id: 'run-1', objective: 'Optimise the parser.', created_at: '2026-01-01T00:00:00Z' },
            { id: 'run-2', objective: 'Unobserved Run.', created_at: '2026-01-02T00:00:00Z' }
          ]
        })
      })
    )
    const rows = [...container.querySelectorAll('[data-runs-run]')] as HTMLButtonElement[]
    expect(rows).toHaveLength(2)
    const chipOf = (id: string): string | undefined =>
      rows
        .find((row) => row.getAttribute('data-runs-run') === id)
        ?.querySelector('[data-runs-run-state]')?.getAttribute('data-runs-run-state') ?? undefined
    expect(chipOf('run-2')).toBe('—')
    await act(async () => {
      rows[0].click()
    })
    expect(chipOf('run-2')).toBe('—')
    expect(chipOf('run-1')).toBe('Open · no posts')
  })

  it('does not replace a selected Run with a trial when the trial list refreshes', async () => {
    let listings = 0
    const container = await renderPage(
      deps({
        callPeerList: async () => {
          listings += 1
          return {
            schemaVersion: 1,
            launches: [hostSummary({ launchId: `launch-${listings}`, trialId: `trial-${listings}` })],
            nextCursor: null
          }
        }
      })
    )
    const run = container.querySelector('[data-runs-catalogue] button') as HTMLButtonElement
    await act(async () => {
      run.click()
    })
    expect(container.querySelector('[data-runs-detail="run-1"]')).not.toBeNull()
    const refresh = container.querySelector('[data-runs-trials-refresh]') as HTMLButtonElement
    await act(async () => {
      refresh.click()
    })
    expect(container.querySelector('[data-runs-detail="run-1"]')).not.toBeNull()
    expect(container.querySelector('[data-peer-trial-panel]')).toBeNull()
    // A trial is still selectable from the rail and then owns the pane, with trial controls.
    const trialRow = container.querySelector(
      '[data-peer-trial-entry="launch-2"]'
    ) as HTMLButtonElement
    await act(async () => {
      trialRow.click()
    })
    expect(container.querySelector('[data-peer-trial-panel="launch-2"]')).not.toBeNull()
    expect(container.querySelector('[data-runs-detail]')?.getAttribute('data-runs-detail')).not.toBe('run-1')
  })

  it('clears the previous host’s catalogue and Board observation when the host changes', async () => {
    const hostA = deps({
      hostLabel: 'host A',
      callRunList: async () => ({
        runs: [{ id: 'run-a', objective: 'A run', created_at: '2026-01-01T00:00:00Z' }]
      })
    })
    const hostB = deps({
      hostLabel: 'host B',
      receipts: [],
      callPeerList: async () => ({ schemaVersion: 1, launches: [], nextCursor: null }),
      callRunList: async () => ({
        runs: [{ id: 'run-b', objective: 'B run', created_at: '2026-01-02T00:00:00Z' }]
      })
    })
    const container = await renderPage(hostA)
    const run = container.querySelector('[data-runs-catalogue] button') as HTMLButtonElement
    await act(async () => {
      run.click()
    })
    expect(container.querySelector('[data-runs-detail="run-a"]')).not.toBeNull()
    expect(container.querySelector('[data-run-board-panel="run-a"]')).not.toBeNull()

    await act(async () => {
      root?.render(
        <TooltipProvider>
          <RunsPageView {...hostB} />
        </TooltipProvider>
      )
    })
    expect(container.textContent).toContain('B run')
    expect(container.textContent).not.toContain('A run')
    expect(container.querySelector('[data-runs-detail="run-a"]')).toBeNull()
    expect(container.querySelector('[data-run-board-panel="run-a"]')).toBeNull()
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
  it('keeps the open trial when a refresh lists a newer launch first', async () => {
    // Newest-first is the list's order, not a statement that the operator changed subject: an
    // auto-selected trial must not be replaced under a reading operator when another launch is
    // recorded. Reading the trial in the detail pane is what pins it.
    const newer = hostSummary({
      launchId: 'launch-new',
      trialId: 'trial-new',
      createdAt: '2026-02-01T00:00:00Z'
    })
    let listCalls = 0
    const container = await renderPage(
      deps({
        callPeerList: async () => {
          listCalls += 1
          return {
            schemaVersion: 1,
            launches: listCalls === 1 ? [] : [newer],
            nextCursor: null
          }
        }
      })
    )
    expect(container.querySelector('[data-peer-trial-selected="launch-1"]')).not.toBeNull()

    const refresh = container.querySelector('[data-runs-trials-refresh]') as HTMLButtonElement
    await act(async () => {
      refresh.click()
    })
    // The newer launch is listed, and the open detail is still the trial the operator was reading.
    expect(container.querySelector('[data-peer-trial-entry="launch-new"]')).not.toBeNull()
    expect(container.querySelector('[data-peer-trial-selected="launch-1"]')).not.toBeNull()
  })

  it('switches the rail between Peer Trials and Runs without mapping one selection onto the other', async () => {
    const container = await renderPage(deps())
    // The trial authority is the default view; both lists stay mounted so neither remounts on a
    // tab switch and each keeps its own refresh, filter and pagination state.
    expect(
      container.querySelector('[data-runs-rail-tab="trials"]')?.getAttribute('aria-selected')
    ).toBe('true')
    expect(container.querySelector('[data-peer-trial-panel="launch-1"]')).not.toBeNull()

    const runRow = container.querySelector('[data-runs-run="run-1"]') as HTMLButtonElement
    await act(async () => {
      runRow.click()
    })
    expect(
      container.querySelector('[data-runs-rail-tab="runs"]')?.getAttribute('aria-selected')
    ).toBe('true')
    expect(container.querySelector('[data-runs-detail="run-1"]')).not.toBeNull()
    expect(container.querySelector('[data-peer-trial-panel]')).toBeNull()

    const trialsTab = container.querySelector('[data-runs-rail-tab="trials"]') as HTMLButtonElement
    await act(async () => {
      trialsTab.focus()
    })
    expect(container.querySelector('[data-peer-trial-panel="launch-1"]')).not.toBeNull()
    expect(container.querySelector('[data-runs-detail]')).toBeNull()

    // Each tab remembers its own subject: returning to Runs restores the Run, never a trial.
    const runsTab = container.querySelector('[data-runs-rail-tab="runs"]') as HTMLButtonElement
    await act(async () => {
      runsTab.focus()
    })
    expect(container.querySelector('[data-runs-detail="run-1"]')).not.toBeNull()
  })

  it('opens the selected detail above the fold on a narrow pane and returns to the list', async () => {
    const container = await renderPage(deps())
    const aside = container.querySelector('aside') as HTMLElement
    const detail = container.querySelector('[data-runs-detail-pane]') as HTMLElement
    // Narrow master-detail starts on the list; the detail pane is not shown yet.
    expect(detail.className).toContain('hidden')

    const row = container.querySelector('[data-peer-trial-entry="launch-1"]') as HTMLButtonElement
    await act(async () => {
      row.click()
    })
    expect(aside.className).toContain('hidden')
    expect(detail.className).not.toContain('hidden')
    // Each pane scrolls itself, so the list keeps its position while the detail is shown.
    expect(aside.className).toContain('overflow-y-auto')
    expect(detail.className).toContain('overflow-y-auto')

    const back = container.querySelector('[data-runs-back]') as HTMLButtonElement
    expect(back.textContent).toContain('Back to Peer Trials')
    await act(async () => {
      back.click()
    })
    expect(aside.className).not.toContain('hidden')
    expect(detail.className).toContain('hidden')
  })

  it('opens the trial Board for only the Run ids the projection reported', async () => {
    const inspected: string[] = []
    const container = await renderPage(
      deps({
        callBoardInspect: async (args) => {
          inspected.push(args.run)
          return {
            counts: {
              postCount: 0,
              bodyBytesTotal: 0,
              accessCount: 0,
              accessBytesTotal: 0,
              revision: 1,
              closedAt: null
            },
            page: { posts: [], nextSince: 0, hasMore: false, highWater: 0 }
          }
        }
      })
    )
    const boardTab = container.querySelector(
      '[data-peer-trial-tab="board"]'
    ) as HTMLButtonElement
    await act(async () => {
      // Radix activates on focus (automatic activation) — this is the keyboard path.
      boardTab.focus()
    })
    expect(container.querySelector('[data-peer-trial-board-run="run-1"]')).toBeNull()
    expect(container.querySelector('[data-run-board-panel="run-1"]')).not.toBeNull()
    expect(inspected).toEqual(['run-1'])
  })

  it('does not guess a Run for a trial whose members report none', async () => {
    const inspected: string[] = []
    const base = status()
    const container = await renderPage(
      deps({
        callPeerStatus: async () =>
          status({
            overview: {
              ...base.overview!,
              members: (base.overview?.members ?? []).map((member) => ({
                ...member,
                runId: null
              }))
            }
          }),
        callBoardInspect: async (args) => {
          inspected.push(args.run)
          throw new Error('nothing to inspect')
        }
      })
    )
    const boardTab = container.querySelector(
      '[data-peer-trial-tab="board"]'
    ) as HTMLButtonElement
    await act(async () => {
      boardTab.focus()
    })
    expect(container.querySelector('[data-peer-trial-board-empty]')).not.toBeNull()
    expect(container.querySelector('[data-run-board-panel]')).toBeNull()
    expect(inspected).toEqual([])
  })
})
