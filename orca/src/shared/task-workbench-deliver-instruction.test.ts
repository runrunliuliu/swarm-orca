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

describe('buildTaskWorkbenchDeliverInstruction — write grant scoping (issue #699)', () => {
  it('keeps the unrestricted PR mandate when no grant is supplied', () => {
    const text = buildTaskWorkbenchDeliverInstruction(baseInput())
    expect(text).toContain(
      '3. Integrate only through a pull request against the target branch.'
    )
    expect(text).not.toContain('Write authorization for this launch')
  })

  it('scopes a createPr=false grant to authorized writes only', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        grant: { commit: true, pushSource: true, createPr: false },
        mergePullRequest: false,
        closeIssue: false
      })
    )
    expect(text).toContain('create pull request NOT authorized')
    expect(text).toContain('Do not create a pull request: creating one was not authorized')
    expect(text).toContain('You may push the source branch')
    expect(text).not.toContain('Integrate only through a pull request')
    expect(text).toContain('the integration mode does not apply')
  })

  it('denies push and commit explicitly on a check-only grant', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        grant: { commit: false, pushSource: false, createPr: false },
        mergePullRequest: false,
        closeIssue: false
      })
    )
    expect(text).toContain('commit NOT authorized')
    expect(text).toContain('push source branch NOT authorized')
    expect(text).toContain('create pull request NOT authorized')
    expect(text).toContain('do not push the source branch')
    expect(text).toContain('Verify the change in place and report it')
  })

  it('names a reconciled existing pull request for merge reuse', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        existingPullRequest: { number: 42, url: 'https://example.test/pull/42' }
      })
    )
    expect(text).toContain('Existing pull request: #42 — https://example.test/pull/42')
    expect(text).toContain('Merge the existing pull request #42')
    expect(text).toContain('`gh pr merge 42 --merge`')
  })
})
