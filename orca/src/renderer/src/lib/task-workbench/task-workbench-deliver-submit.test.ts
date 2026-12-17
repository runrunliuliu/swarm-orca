import { beforeEach, describe, expect, it, vi } from 'vitest'

// Issue #289: the shared submit path both delivery hosts call. It owns the
// submit-time model revalidation — a model disabled or Reloaded away while
// the panel was open must refuse the launch (`model-unavailable`) instead of
// silently starting another model or falling back to the default.
const mocks = vi.hoisted(() => ({
  validateTaskWorkbenchDeliverModel: vi.fn(),
  launchTaskWorkbenchDeliver: vi.fn(),
  readTaskWorkbenchDeliverArchiveRoot: vi.fn()
}))

vi.mock('./task-workbench-deliver-model-read', () => ({
  validateTaskWorkbenchDeliverModel: mocks.validateTaskWorkbenchDeliverModel
}))

vi.mock('@/runtime/runtime-deliver-archive-root-client', () => ({
  readTaskWorkbenchDeliverArchiveRoot: mocks.readTaskWorkbenchDeliverArchiveRoot
}))

vi.mock('./task-workbench-deliver-launch', () => ({
  launchTaskWorkbenchDeliver: mocks.launchTaskWorkbenchDeliver
}))

import { submitTaskWorkbenchDeliver } from './task-workbench-deliver-submit'

const BASE = {
  worktreeId: 'repo-1::/work/tree',
  targetBranch: 'main',
  integrationMode: 'pr' as const,
  mergePullRequest: true,
  closeIssue: false,
  archiveAfter: false,
  source: 'task_page' as const
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.validateTaskWorkbenchDeliverModel.mockResolvedValue(true)
  mocks.readTaskWorkbenchDeliverArchiveRoot.mockResolvedValue(null)
  mocks.launchTaskWorkbenchDeliver.mockReturnValue({
    ok: true,
    tabId: 'tab-1',
    settlement: Promise.resolve({ state: 'submitted' })
  })
})

describe('submitTaskWorkbenchDeliver', () => {
  it('launches with the explicit model when it still validates', async () => {
    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex', model: 'gpt-5.6-sol', modelAgent: 'codex' },
      issueNumber: 412
    })

    expect(result).toEqual({ ok: true })
    expect(mocks.validateTaskWorkbenchDeliverModel).toHaveBeenCalledWith(
      BASE.worktreeId,
      'codex',
      'gpt-5.6-sol'
    )
    expect(mocks.launchTaskWorkbenchDeliver).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreeId: BASE.worktreeId,
        agent: 'codex',
        model: 'gpt-5.6-sol',
        modelAgent: 'codex',
        issueNumber: 412,
        source: 'task_page'
      })
    )
  })

  it('refuses with model-unavailable and never launches a stale pick', async () => {
    mocks.validateTaskWorkbenchDeliverModel.mockResolvedValue(false)

    const result = await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex', model: 'gpt-5.6-gone', modelAgent: 'codex' }
    })

    expect(result).toEqual({ ok: false, reason: 'model-unavailable' })
    expect(mocks.launchTaskWorkbenchDeliver).not.toHaveBeenCalled()
  })

  it('skips revalidation for "Agent default" and passes the empty string through', async () => {
    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'codex', model: '', modelAgent: 'codex' }
    })

    expect(mocks.validateTaskWorkbenchDeliverModel).not.toHaveBeenCalled()
    expect(mocks.launchTaskWorkbenchDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ model: '' })
    )
  })

  it('omits the model key entirely when the field was not offered', async () => {
    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'aider' }
    })

    expect(mocks.validateTaskWorkbenchDeliverModel).not.toHaveBeenCalled()
    const input = mocks.launchTaskWorkbenchDeliver.mock.calls[0][0]
    expect('model' in input).toBe(false)
    expect('modelAgent' in input).toBe(false)
  })

  it('validates against the picked agent when modelAgent is absent', async () => {
    await submitTaskWorkbenchDeliver({
      ...BASE,
      value: { ...BASE, agent: 'devin', model: 'swe-2-flash-medium' }
    })

    expect(mocks.validateTaskWorkbenchDeliverModel).toHaveBeenCalledWith(
      BASE.worktreeId,
      'devin',
      'swe-2-flash-medium'
    )
  })

  it('injects the host-verified archiveRoot into the launch input (issue #328)', async () => {
    mocks.readTaskWorkbenchDeliverArchiveRoot.mockResolvedValue('/archive/root')

    await submitTaskWorkbenchDeliver({ ...BASE, value: { ...BASE, agent: 'codex' } })

    expect(mocks.readTaskWorkbenchDeliverArchiveRoot).toHaveBeenCalledWith(BASE.worktreeId)
    expect(mocks.launchTaskWorkbenchDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ archiveRoot: '/archive/root' })
    )
  })

  it('omits archiveRoot entirely when the host reports none configured', async () => {
    await submitTaskWorkbenchDeliver({ ...BASE, value: { ...BASE, agent: 'codex' } })

    const input = mocks.launchTaskWorkbenchDeliver.mock.calls[0][0]
    expect('archiveRoot' in input).toBe(false)
  })

  it('propagates the launcher refusal reasons unchanged', async () => {
    for (const reason of ['no-agent', 'already-delivering', 'agent-unavailable'] as const) {
      mocks.launchTaskWorkbenchDeliver.mockReturnValue({ ok: false, reason })

      const result = await submitTaskWorkbenchDeliver({
        ...BASE,
        value: { ...BASE, agent: 'codex' }
      })

      expect(result).toEqual({ ok: false, reason })
    }
  })
})
