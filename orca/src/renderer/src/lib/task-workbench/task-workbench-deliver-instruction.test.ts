import { describe, expect, it } from 'vitest'
import {
  buildTaskWorkbenchDeliverInstruction,
  type TaskWorkbenchDeliverInput
} from './task-workbench-deliver-instruction'

function baseInput(overrides: Partial<TaskWorkbenchDeliverInput> = {}): TaskWorkbenchDeliverInput {
  return {
    worktreeId: 'repo-1::/work/issue-381',
    targetBranch: 'main',
    integrationMode: 'pr',
    mergePullRequest: true,
    closeIssue: true,
    issueNumber: 381,
    archiveAfter: false,
    source: 'task_page',
    ...overrides
  }
}

describe('buildTaskWorkbenchDeliverInstruction — Auto Evolve HEAD drift (issue #381)', () => {
  it('includes HEAD drift review guidance while preserving original reviewedHead for record-merge', () => {
    const reviewedHead = 'aaaa111122223333444455556666777788889999'
    const liveHead = 'bbbb222233334444555566667777888899990000'
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        deliveryReceipt: {
          taskKey: 'repo-1:381',
          attemptId: 'att-1',
          reviewedHead,
          liveHead
        }
      })
    )

    expect(text).toContain(`Reviewed HEAD: ${reviewedHead}`)
    expect(text).toContain(`Current HEAD: ${liveHead}`)
    expect(text).toContain(`\`${reviewedHead}..HEAD\``)
    // Issue #519: drift scopes the review to the increment, not the whole change.
    expect(text).toContain('independent review of that increment')
    expect(text).toContain(
      `record-merge --task-key "repo-1:381" --attempt-id "att-1" --reviewed-head "${reviewedHead}"`
    )
  })

  it('omits HEAD drift note when liveHead matches reviewedHead or is absent', () => {
    const reviewedHead = 'aaaa111122223333444455556666777788889999'
    const sameHead = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        deliveryReceipt: {
          taskKey: 'repo-1:381',
          attemptId: 'att-1',
          reviewedHead,
          liveHead: reviewedHead
        }
      })
    )
    const noLiveHead = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        deliveryReceipt: {
          taskKey: 'repo-1:381',
          attemptId: 'att-1',
          reviewedHead
        }
      })
    )

    for (const text of [sameHead, noLiveHead]) {
      expect(text).not.toContain('Reviewed HEAD:')
      expect(text).not.toContain('..HEAD')
      // Issue #519: without drift there is no review requirement at all.
      expect(text).not.toContain('independent review')
      expect(text).toContain(`--reviewed-head "${reviewedHead}"`)
    }
  })
})
