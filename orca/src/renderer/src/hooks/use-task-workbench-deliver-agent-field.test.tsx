// @vitest-environment happy-dom

import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Issue #289: the delivery panel's shared agent-field lifecycle — open,
// refresh, retry, close — must drop a host read that resolves after the
// panel moved on, so a stale answer never replaces a newer one.
const mocks = vi.hoisted(() => ({
  describeTaskWorkbenchDeliverAgentField: vi.fn(),
  enrichTaskWorkbenchDeliverAgentField: vi.fn()
}))

vi.mock('@/lib/task-workbench/task-workbench-deliver-model-field', () => ({
  describeTaskWorkbenchDeliverAgentField: mocks.describeTaskWorkbenchDeliverAgentField
}))

vi.mock('@/lib/task-workbench/task-workbench-deliver-model-read', () => ({
  enrichTaskWorkbenchDeliverAgentField: mocks.enrichTaskWorkbenchDeliverAgentField
}))

import { useTaskWorkbenchDeliverAgentField } from './use-task-workbench-deliver-agent-field'
import type { TaskWorkbenchDeliverAgentField } from '@/lib/task-workbench/task-workbench-deliver-model-field'

function fieldFor(_worktreeId: string): TaskWorkbenchDeliverAgentField {
  return {
    agents: ['codex'],
    resolvedAgent: 'codex',
    modelFields: {
      codex: { agent: 'codex', state: 'loading', options: [] }
    }
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.describeTaskWorkbenchDeliverAgentField.mockImplementation(fieldFor)
  mocks.enrichTaskWorkbenchDeliverAgentField.mockImplementation(
    async (_worktreeId: string, field: TaskWorkbenchDeliverAgentField) => field
  )
})

describe('useTaskWorkbenchDeliverAgentField', () => {
  it('opens on the synchronous description, then swaps in the enriched field', async () => {
    const enriched = fieldFor('wt-a')
    mocks.enrichTaskWorkbenchDeliverAgentField.mockResolvedValue(enriched)
    const { result } = renderHook(() => useTaskWorkbenchDeliverAgentField())

    act(() => result.current.refresh('wt-a'))
    expect(result.current.agentField?.agents).toEqual(['codex'])

    await waitFor(() => expect(mocks.enrichTaskWorkbenchDeliverAgentField).toHaveBeenCalled())
    await waitFor(() =>
      expect(result.current.agentField).toBe(enriched)
    )
  })

  it('drops a slow answer that resolves after a newer refresh', async () => {
    const slow = deferred<TaskWorkbenchDeliverAgentField>()
    const fast = deferred<TaskWorkbenchDeliverAgentField>()
    mocks.enrichTaskWorkbenchDeliverAgentField
      .mockImplementationOnce(() => slow.promise)
      .mockImplementationOnce(() => fast.promise)
    const { result } = renderHook(() => useTaskWorkbenchDeliverAgentField())

    act(() => result.current.refresh('wt-a'))
    act(() => result.current.refresh('wt-b'))

    const freshField = fieldFor('wt-b')
    await act(async () => fast.resolve(freshField))
    expect(result.current.agentField).toBe(freshField)

    // The stale wt-a answer lands last and must be discarded.
    const staleField = fieldFor('wt-a')
    await act(async () => slow.resolve(staleField))
    expect(result.current.agentField).toBe(freshField)
  })

  it('drops the pending read on close and re-reads on retry', async () => {
    const pending = deferred<TaskWorkbenchDeliverAgentField>()
    mocks.enrichTaskWorkbenchDeliverAgentField.mockImplementation(() => pending.promise)
    const { result } = renderHook(() => useTaskWorkbenchDeliverAgentField())

    act(() => result.current.refresh('wt-a'))
    act(() => result.current.close())
    await act(async () => pending.resolve(fieldFor('wt-a')))
    expect(mocks.enrichTaskWorkbenchDeliverAgentField).toHaveBeenCalledTimes(1)

    mocks.enrichTaskWorkbenchDeliverAgentField.mockImplementation(
      async (_id: string, field: TaskWorkbenchDeliverAgentField) => field
    )
    // close() forgets the workspace, so retry alone has nothing to re-read;
    // a reopen via refresh restores it, then retry re-runs the same read.
    act(() => result.current.refresh('wt-a'))
    await waitFor(() =>
      expect(mocks.enrichTaskWorkbenchDeliverAgentField).toHaveBeenCalledTimes(2)
    )
    act(() => result.current.retry())
    expect(mocks.describeTaskWorkbenchDeliverAgentField).toHaveBeenCalledTimes(3)
    expect(mocks.enrichTaskWorkbenchDeliverAgentField).toHaveBeenCalledTimes(3)
  })
})
