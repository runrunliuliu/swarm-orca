// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { RunsPageView, type RunsPageDeps } from './RunsPage'
import type { RuntimeMentoredPair } from '@/lib/mentor-pair-persistence'

function mentoredPair(runId = 'run-1', worktreeId = 'wt-mentored'): RuntimeMentoredPair {
  return {
    worktreeId,
    runId,
    worker: {
      handle: 'term-worker',
      ptyId: 'pty-worker',
      incarnationId: null,
      executionHostId: null
    },
    mentor: {
      handle: 'term-mentor',
      ptyId: 'pty-mentor',
      incarnationId: null,
      executionHostId: null
    },
    workerAgent: 'claude',
    mentorAgent: 'claude',
    mentorModel: null,
    layout: 'split',
    status: 'active',
    source: 'ui',
    releasedAt: null,
    lastTurnCount: null,
    barDismissed: false,
    createdAt: 1,
    updatedAt: 1
  }
}

function mailboxRaw(
  id: string,
  sequence: number,
  fromHandle: string,
  toHandle: string,
  subject: string,
  body: string,
  runId = 'run-1'
): unknown {
  return {
    id,
    run_id: runId,
    from_handle: fromHandle,
    to_handle: toHandle,
    type: 'status',
    subject,
    body,
    created_at: `2026-01-01T00:00:${String(sequence).padStart(2, '0')}Z`,
    sequence,
    thread_id: null
  }
}

function boardDisabled(): never {
  throw Object.assign(new Error('disabled'), { code: 'board_disabled' })
}

function deps(overrides: Partial<RunsPageDeps> = {}): RunsPageDeps {
  return {
    hostLabel: 'local execution host',
    receipts: [],
    callRunList: async () => ({
      runs: [
        {
          id: 'run-1',
          objective: 'Mentored pair: fix the parser.',
          created_at: '2026-01-01T00:00:00Z'
        }
      ]
    }),
    callWorkerList: async () => ({ workers: [] }),
    callBoardInspect: async () => {
      boardDisabled()
    },
    callPeerStatus: async () => {
      throw new Error('unexpected peer status read')
    },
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

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

function button(container: HTMLElement, selector: string): HTMLButtonElement {
  const element = container.querySelector<HTMLElement>(selector)
  if (!(element instanceof HTMLButtonElement)) {
    throw new Error(`missing button ${selector}`)
  }
  return element
}

afterEach(() => {
  act(() => {
    root?.unmount()
  })
  root = null
  document.body.innerHTML = ''
})

describe('RunsPageView mentored mailbox', () => {
  it('opens a mentored Run on its mailbox stream when the Board is OFF', async () => {
    const container = await renderPage(
      deps({
        callInbox: async () => ({
          messages: [
            mailboxRaw(
              'm1',
              1,
              'term-worker',
              'term-mentor',
              'checkpoint:plan-gate',
              'checkpoint: plan-gate\n\nPlan is minimal and renderer-only.'
            ),
            mailboxRaw(
              'm2',
              2,
              'term-mentor',
              'run:run-1',
              'Re: checkpoint:plan-gate',
              'verdict: go\ncheckpoint: plan-gate\n\nPlan accepted.'
            )
          ]
        }),
        callMentoredPairList: async () => ({ kind: 'ok', pairs: [mentoredPair()] })
      })
    )
    const run = button(container, '[data-runs-catalogue] button')
    await act(async () => {
      run.click()
    })
    await flush()
    await flush()
    expect(container.querySelector('[data-runs-tabpanel="messages"]')).not.toBeNull()
    expect(container.querySelector('[data-mailbox-stream]')?.textContent).toContain(
      'Plan is minimal and renderer-only.'
    )
    expect(container.querySelector('[data-mailbox-verdict-badge="go"]')).not.toBeNull()
    expect(container.querySelector('[data-run-pair-badge]')?.textContent).toContain('active')
    expect(container.querySelector('[data-pair-endpoints]')).not.toBeNull()
    expect(container.querySelector('[data-runs-run-pair="mentored"]')).not.toBeNull()
    expect(
      container
        .querySelector('[data-runs-run-board-state]')
        ?.getAttribute('data-runs-run-board-state')
    ).toBe('disabled')
  })

  it('isolates mailbox messages per selected Run', async () => {
    const container = await renderPage(
      deps({
        callRunList: async () => ({
          runs: [
            { id: 'run-1', objective: 'First Run.', created_at: '2026-01-01T00:00:00Z' },
            { id: 'run-2', objective: 'Second Run.', created_at: '2026-01-02T00:00:00Z' }
          ]
        }),
        callInbox: async (args) => ({
          messages:
            args.run === 'run-1'
              ? [
                  mailboxRaw(
                    'm1',
                    1,
                    'term-worker',
                    'term-mentor',
                    'checkpoint:plan-gate',
                    'checkpoint: plan-gate\n\nRun one plan.',
                    'run-1'
                  )
                ]
              : [
                  mailboxRaw(
                    'm2',
                    1,
                    'term-worker',
                    'term-mentor',
                    'checkpoint:plan-gate',
                    'checkpoint: plan-gate\n\nRun two plan.',
                    'run-2'
                  )
                ]
        }),
        callMentoredPairList: async () => ({
          kind: 'ok',
          pairs: [mentoredPair('run-1', 'wt-1'), mentoredPair('run-2', 'wt-2')]
        })
      })
    )
    const run1 = button(container, '[data-runs-run="run-1"]')
    await act(async () => {
      run1.click()
    })
    await flush()
    await flush()
    expect(container.querySelector('[data-mailbox-message="m1"]')).not.toBeNull()
    expect(container.querySelector('[data-mailbox-message="m2"]')).toBeNull()

    const run2 = button(container, '[data-runs-run="run-2"]')
    await act(async () => {
      run2.click()
    })
    await flush()
    await flush()
    await flush()
    expect(container.querySelector('[data-mailbox-message="m2"]')).not.toBeNull()
    expect(container.querySelector('[data-mailbox-message="m1"]')).toBeNull()
  })

  it('keeps the last mailbox rows visible and stale when a refresh fails', async () => {
    let fail = false
    const container = await renderPage(
      deps({
        callInbox: async () => {
          if (fail) {
            throw new Error('inbox down')
          }
          return {
            messages: [
              mailboxRaw(
                'm1',
                1,
                'term-worker',
                'term-mentor',
                'checkpoint:plan-gate',
                'checkpoint: plan-gate\n\nPlan is minimal.'
              )
            ]
          }
        },
        callMentoredPairList: async () => ({ kind: 'ok', pairs: [mentoredPair()] })
      })
    )
    const run = button(container, '[data-runs-catalogue] button')
    await act(async () => {
      run.click()
    })
    await flush()
    await flush()
    expect(container.querySelector('[data-mailbox-message="m1"]')).not.toBeNull()

    fail = true
    const refresh = button(container, '[data-mailbox-refresh]')
    await act(async () => {
      refresh.click()
    })
    await flush()
    expect(container.querySelector('[data-mailbox-error]')?.textContent).toContain('inbox down')
    expect(container.querySelector('[data-mailbox-error]')?.textContent).toContain('may be stale')
    expect(container.querySelector('[data-mailbox-message="m1"]')).not.toBeNull()
  })

  it.each(['ok', 'unsupported', 'unavailable'] as const)(
    'does not infer a mentored pair from the objective when the pair list is %s',
    async (kind) => {
      const container = await renderPage(
        deps({
          callInbox: async () => ({ messages: [] }),
          callMentoredPairList: async () => (kind === 'ok' ? { kind: 'ok', pairs: [] } : { kind })
        })
      )
      const run = button(container, '[data-runs-catalogue] button')
      await act(async () => {
        run.click()
      })
      await flush()
      await flush()
      expect(container.querySelector('[data-runs-run-pair="mentored"]')).toBeNull()
      expect(container.querySelector('[data-run-pair-badge]')).toBeNull()
      expect(container.querySelector('[data-runs-tabpanel="board"]')).not.toBeNull()
      expect(container.querySelector('[data-runs-tabpanel="messages"]')).toBeNull()
    }
  )
})
