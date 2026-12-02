// @vitest-environment happy-dom

import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  RetrospectiveReportRow,
  TaskWorkbenchRetrospectiveAnswer
} from '../../../shared/task-workbench-retrospective-types'
import type { ExecutionHostId } from '../../../shared/execution-host'
import {
  useTaskWorkbenchRetrospective,
  retrospectiveExecutionHost
} from './use-task-workbench-retrospective'

/**
 * The retrospective hook's own contract (README §7.14.2–§7.14.3, issue #124).
 *
 * What this file owns: which key is asked for, that the answer reaches the
 * projection, that a read in flight is **not** rendered as `unknown`, and that a
 * late or failed answer never lands on a newer query or a gone component.
 *
 * What it does not own: the mapping itself (Worker A's
 * `task-workbench-retrospective.test.ts` pins every field) and the merge into the
 * panel's `view` (`github-item-dialog-orca-tab.test.tsx`). The projection is
 * therefore the real one — a stubbed projection would make "six states" a test of
 * the stub.
 */

const retrospective = vi.fn()
const consoleError = vi.spyOn(console, 'error')

/** Installs the preload bridge for one test. `Object.defineProperty` keeps the stub
 *  cast-free: the real `Window['api']` is the whole preload surface, while a test
 *  wants exactly the one channel under test, so the value is written as data
 *  instead of being asserted into that type. */
function stubApi(value: unknown): void {
  Object.defineProperty(window, 'api', { configurable: true, value })
}

beforeEach(() => {
  retrospective.mockReset()
  consoleError.mockReset()
  // The preload surface, exactly as `src/preload/api-types.ts` declares it.
  stubApi({ taskWorkbench: { retrospective } })
})

afterEach(() => {
  consoleError.mockRestore()
})

function okRow(overrides: Partial<RetrospectiveReportRow> = {}): RetrospectiveReportRow {
  return {
    line: 1,
    path: '/private/archive/issue-412/attempt-1',
    attempt: 'issue-412-attempt-1',
    issue: 412,
    worktree: 'id:repo-web-app::/tmp/wt-feature-add-login',
    generatedAt: '2026-12-01T09:12:00Z',
    recordedAt: '2026-12-01T09:14:00Z',
    recordedCompleteness: 'partial',
    recordedFindings: { count: 1, bySeverity: { high: 1 } },
    report: { name: 'report.json', sha256: 'a'.repeat(64), bytes: 4096 },
    facts: { name: 'issue-facts.json', sha256: 'b'.repeat(64), bytes: 2048 },
    state: 'ok',
    reasons: [],
    completeness: {
      verdict: 'partial',
      gaps: [
        { kind: 'git_activity_outside_sessions', detail: 'two commits landed outside a session' },
        { kind: 'ledger_alignment', detail: 'ledger alignment not verified' }
      ]
    },
    findings: { count: 1, bySeverity: { high: 1 } },
    document: {
      findings: [
        {
          severity: 'high',
          dimension: 'orientation_tax',
          category: 'blind_search',
          title: 'Read the checkout before the symbol index',
          root_cause: 'The pane searched first.',
          measured_waste: { turns: 9, wall_seconds: 640, source: 'facts' },
          proposal: {
            target_path: 'swarm/ORIENTATION.md',
            change_summary: 'Add the missing row.',
            verification_metric: 'symbol searches per pane'
          },
          evidence_pointers: [
            {
              agent: 'claude',
              session_id: 'sess-a1f9',
              line_start: 44,
              line_end: 71,
              prefix_sha256: '3f9c2ab1d4e5f607'
            }
          ]
        }
      ]
    },
    ...overrides
  }
}

/** The four fields every lookup state answers with; only `archived` /
 *  `unverified` add rows and only `none` adds declarations. */
function answered(
  state: TaskWorkbenchRetrospectiveAnswer['state'],
  answer: string,
  overrides: Partial<TaskWorkbenchRetrospectiveAnswer> = {}
): TaskWorkbenchRetrospectiveAnswer {
  return {
    state,
    answer,
    reports: [],
    unverified: [],
    none: [],
    skipped: [],
    tailIncomplete: false,
    ...overrides
  }
}

type LookupStateCase = [TaskWorkbenchRetrospectiveAnswer['state'], string]

/** The states whose own `answer` sentence the face prints verbatim; typed as one
 *  table so `it.each` hands the callback a `state` the helper already accepts. */
const LOOKUP_STATE_CASES: LookupStateCase[] = [
  ['unknown', 'unknown (no retrospective report registered for issue:412)'],
  [
    'disabled',
    'archive root not configured (ORCA_RETROSPECTIVE_ARCHIVE_ROOT); set it to read retrospective reports'
  ],
  ['none', 'none (retrospective was skipped: single-mode task)'],
  ['unverified', 'unverified (report_sha256_mismatch)']
]

type HostAgreementCase = [
  readonly { executionHostId?: ExecutionHostId | null }[],
  ExecutionHostId | null
]

/** Every shape the workspace list can take. Mixed hosts are deliberately `null`:
 *  guessing which archive the task ran against would invent a state (§7.14.3). */
const HOST_AGREEMENT_CASES: HostAgreementCase[] = [
  [[], null],
  [[{ executionHostId: 'local' }], null],
  [[{}, { executionHostId: 'local' }], null],
  [[{ executionHostId: 'ssh:build-box' }], 'ssh:build-box'],
  [[{ executionHostId: 'ssh:build-box' }, { executionHostId: 'ssh:build-box' }], 'ssh:build-box'],
  [[{ executionHostId: 'ssh:build-box' }, { executionHostId: 'local' }], null],
  [[{ executionHostId: 'ssh:build-box' }, { executionHostId: 'runtime:vm-1' }], null]
]

describe('useTaskWorkbenchRetrospective', () => {
  it('asks for the page’s issue number and projects the answer', async () => {
    retrospective.mockResolvedValue(
      answered('archived', 'archived: 1 report(s) for issue:412', { reports: [okRow()] })
    )

    const { result } = renderHook(() =>
      useTaskWorkbenchRetrospective({ issue: 412, executionHost: null })
    )

    expect(retrospective).toHaveBeenCalledTimes(1)
    expect(retrospective).toHaveBeenCalledWith({ issue: 412 })
    await waitFor(() => expect(result.current.pending).toBe(false))
    expect(result.current.view).toMatchObject({
      state: 'archived',
      answer: 'archived: 1 report(s) for issue:412',
      skippedLines: [],
      tailIncomplete: false
    })
    expect(result.current.view?.rows).toHaveLength(1)
    // The projection, not the hook, decides these; asserted once so a change of
    // projection cannot silently detach from this wiring.
    expect(result.current.view?.rows[0]).toMatchObject({
      key: 'line:1',
      state: 'ok',
      verdict: 'partial',
      findingsCount: 1,
      highestSeverity: 'high',
      gapsCount: 2
    })
  })

  it('does not render a state while the answer is in flight', async () => {
    let resolve: (answer: TaskWorkbenchRetrospectiveAnswer) => void = () => {}
    retrospective.mockReturnValue(
      new Promise<TaskWorkbenchRetrospectiveAnswer>((settle) => {
        resolve = settle
      })
    )

    const { result } = renderHook(() =>
      useTaskWorkbenchRetrospective({ issue: 412, executionHost: null })
    )

    // §7.14.3: a slow read is not `unknown`. The face must stay absent, because
    // `unknown` means "nobody ever declared a report", which is a claim.
    expect(result.current).toEqual({ pending: true, view: null })

    await act(async () => {
      resolve(answered('unknown', 'unknown (no retrospective report registered for issue:412)'))
    })

    await waitFor(() => expect(result.current.pending).toBe(false))
    expect(result.current.view?.state).toBe('unknown')
  })

  it.each(LOOKUP_STATE_CASES)(
    'carries the %s state through with its reason sentence',
    async (state, sentence) => {
      retrospective.mockResolvedValue(
        answered(state, sentence, {
          unverified:
            state === 'unverified'
              ? [okRow({ line: 3, state: 'mismatch', reasons: ['report_sha256_mismatch'] })]
              : [],
          none:
            state === 'none'
              ? [
                  {
                    reason: 'retrospective was skipped: single-mode task',
                    recordedAt: '2026-12-01T09:20:00Z',
                    line: 2
                  }
                ]
              : []
        })
      )

      const { result } = renderHook(() =>
        useTaskWorkbenchRetrospective({ issue: 412, executionHost: null })
      )

      await waitFor(() => expect(result.current.pending).toBe(false))
      expect(result.current.view?.state).toBe(state)
      // Printed verbatim, reason included: the renderer never rewrites the answer.
      expect(result.current.view?.answer).toBe(sentence)
    }
  )

  it('reads nothing when the page names no issue', () => {
    const { result } = renderHook(() =>
      useTaskWorkbenchRetrospective({ issue: null, executionHost: null })
    )

    expect(retrospective).not.toHaveBeenCalled()
    expect(result.current).toEqual({ pending: false, view: null })
  })

  it('reads nothing, and claims nothing, without the preload bridge', () => {
    stubApi({})

    const { result } = renderHook(() =>
      useTaskWorkbenchRetrospective({ issue: 412, executionHost: null })
    )

    expect(retrospective).not.toHaveBeenCalled()
    // Loaded-with-nothing rather than pending forever: a permanent pending would
    // keep the face unmounted for no visible reason.
    expect(result.current).toEqual({ pending: false, view: null })
  })

  it('treats a failed invoke as no answer, not as `unverified`', async () => {
    retrospective.mockRejectedValue(new Error('ipc closed'))

    const { result } = renderHook(() =>
      useTaskWorkbenchRetrospective({ issue: 412, executionHost: null })
    )

    await waitFor(() => expect(result.current.pending).toBe(false))
    // `unverified` is the main process' verdict about the archive's bytes. This
    // renderer read none, so it must not borrow that word.
    expect(result.current.view).toBeNull()
  })

  it('drops an answer that belongs to a superseded issue', async () => {
    let resolveFirst: (answer: TaskWorkbenchRetrospectiveAnswer) => void = () => {}
    retrospective.mockReturnValueOnce(
      new Promise<TaskWorkbenchRetrospectiveAnswer>((settle) => {
        resolveFirst = settle
      })
    )
    retrospective.mockResolvedValue(
      answered('archived', 'archived: 1 report(s) for issue:413', {
        reports: [okRow({ issue: 413, line: 1 })]
      })
    )

    const { result, rerender } = renderHook(
      ({ issue }: { issue: number }) =>
        useTaskWorkbenchRetrospective({ issue, executionHost: null }),
      { initialProps: { issue: 412 } }
    )
    rerender({ issue: 413 })

    // The first render of a new key must not show the previous issue's report.
    expect(result.current).toEqual({ pending: true, view: null })

    await act(async () => {
      resolveFirst(
        answered('archived', 'archived: 1 report(s) for issue:412', { reports: [okRow()] })
      )
    })

    await waitFor(() => expect(result.current.pending).toBe(false))
    expect(result.current.view?.answer).toBe('archived: 1 report(s) for issue:413')
  })

  it('does not set state after unmount', async () => {
    let resolve: (answer: TaskWorkbenchRetrospectiveAnswer) => void = () => {}
    retrospective.mockReturnValue(
      new Promise<TaskWorkbenchRetrospectiveAnswer>((settle) => {
        resolve = settle
      })
    )

    const { unmount } = renderHook(() =>
      useTaskWorkbenchRetrospective({ issue: 412, executionHost: null })
    )
    unmount()

    await act(async () => {
      resolve(answered('unknown', 'unknown (no retrospective report registered for issue:412)'))
    })

    expect(consoleError).not.toHaveBeenCalled()
  })
})

describe('a remote task is answered on its own host, not by this archive', () => {
  it('projects remote without asking the local archive', async () => {
    retrospective.mockResolvedValue(
      answered('unknown', 'unknown (no retrospective report registered for issue:412)')
    )

    const { result } = renderHook(() =>
      useTaskWorkbenchRetrospective({ issue: 412, executionHost: 'ssh:build-box' })
    )

    // §7.14.3 / §7.14.5: the local index cannot know a remote task, so asking it
    // would print 未运行 for a task that may well have run.
    expect(retrospective).not.toHaveBeenCalled()
    expect(result.current.pending).toBe(false)
    expect(result.current.view).toMatchObject({
      state: 'remote',
      rows: [],
      skippedLines: [],
      tailIncomplete: false
    })
    // The sentence says where the archive is, instead of claiming there is none.
    expect(result.current.view?.answer ?? '').not.toBe('')
    expect(result.current.view?.answer).not.toMatch(/unknown|not run/i)
    await waitFor(() => expect(retrospective).not.toHaveBeenCalled())
  })

  it('stays absent, rather than remote, when the page names no issue', () => {
    const { result } = renderHook(() =>
      useTaskWorkbenchRetrospective({ issue: null, executionHost: 'ssh:build-box' })
    )

    expect(retrospective).not.toHaveBeenCalled()
    expect(result.current).toEqual({ pending: false, view: null })
  })

  it.each(HOST_AGREEMENT_CASES)('agrees on the host of %j', (workspaces, expected) => {
    expect(retrospectiveExecutionHost(workspaces)).toBe(expected)
  })
})
