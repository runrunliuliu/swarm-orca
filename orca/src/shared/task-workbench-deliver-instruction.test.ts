import { describe, expect, it } from 'vitest'
import {
  buildTaskWorkbenchDeliverInstruction,
  TaskWorkbenchDeliverInstructionParams,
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

  // Issue #728: the dirty-tree tick produces this exact shape — commit scoped
  // by the tick while push and PR creation stay authorized.
  it('states commit authorized when the dirty-tree tick was granted', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        grant: { commit: true, pushSource: true, createPr: true }
      })
    )
    expect(text).toContain('commit authorized')
    expect(text).toContain('push source branch authorized')
    expect(text).toContain('create pull request authorized')
    expect(text).toContain('Integrate only through a pull request')
    // An identical grant without the provenance marker — what an automatic
    // launch can print — must not carry the operator-tick line.
    expect(text).not.toContain('Commit authorization provenance')
  })

  it('marks the commit authorization as the operator tick only when flagged', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        grant: { commit: true, pushSource: true, createPr: true, operatorCommitOptIn: true }
      })
    )
    expect(text).toContain('commit authorized')
    expect(text).toContain(
      'Commit authorization provenance: the operator ticked the commit option in the manual Deliver confirmation for this launch.'
    )
  })

  it('never prints the provenance line on a commit NOT authorized grant', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        grant: { commit: false, pushSource: true, createPr: true, operatorCommitOptIn: true }
      })
    )
    expect(text).toContain('commit NOT authorized')
    expect(text).not.toContain('Commit authorization provenance')
  })

  it('states commit NOT authorized when the tick was offered but left off', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        grant: { commit: false, pushSource: true, createPr: true }
      })
    )
    expect(text).toContain('commit NOT authorized — do not create commits')
    expect(text).toContain('push source branch authorized')
    expect(text).toContain('create pull request authorized')
    expect(text).toContain('Integrate only through a pull request')
  })
})

describe('TaskWorkbenchDeliverInstructionParams — RPC grant boundary (issue #699)', () => {
  const baseParams = {
    worktree: 'repo-1::/work/issue-381',
    targetBranch: 'main',
    integrationMode: 'pr',
    mergePullRequest: true,
    closeIssue: true,
    issueNumber: 381,
    archiveAfter: false
  }

  it('rejects a missing grant instead of defaulting to unrestricted semantics', () => {
    expect(TaskWorkbenchDeliverInstructionParams.safeParse(baseParams).success).toBe(false)
  })

  it('accepts a fully scoped grant', () => {
    const parsed = TaskWorkbenchDeliverInstructionParams.safeParse({
      ...baseParams,
      grant: { commit: false, pushSource: false, createPr: false }
    })
    expect(parsed.success).toBe(true)
  })

  it('rejects the operator opt-in flag at the RPC boundary — only the renderer-local builder may carry it', () => {
    const parsed = TaskWorkbenchDeliverInstructionParams.safeParse({
      ...baseParams,
      grant: { commit: true, pushSource: true, createPr: true, operatorCommitOptIn: true }
    })
    expect(parsed.success).toBe(false)
  })
})

describe('buildTaskWorkbenchDeliverInstruction — no-PR scoped reporting (issue #699)', () => {
  it('never claims a PR, a merge or an issue close when none was authorized', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        grant: { commit: true, pushSource: false, createPr: false },
        mergePullRequest: true,
        closeIssue: true,
        issueNumber: 381
      })
    )
    expect(text).not.toContain('delivered: PR #<number>')
    expect(text).toContain('integration pending (no pull request authorized)')
    expect(text).toContain('No pull request exists to merge')
    expect(text).toContain('Do not close the issue: with no pull request')
    expect(text).not.toContain('gh issue close')
    expect(text).not.toContain('issue #381 closed')
    // Pending integration must not command the completion write (issue #699).
    expect(text).not.toContain('--workspace-status completed')
    expect(text).toContain('do NOT mark this workspace completed')
  })

  it('still closes truthfully when an existing PR may merge', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        grant: { commit: true, pushSource: false, createPr: false },
        mergePullRequest: true,
        closeIssue: true,
        issueNumber: 381,
        existingPullRequest: { number: 42, url: 'https://example.test/pull/42' }
      })
    )
    expect(text).toContain('Merge the existing pull request #42')
    expect(text).toContain('gh issue close #381')
    // The reconciled PR is the vehicle: step 3 must not contradict step 5.
    expect(text).toContain('reconciled pull request already exists — #42')
    expect(text).toContain('Reuse it; never open a duplicate')
    expect(text).not.toContain('a human integrates it later')
    expect(text).toContain('--workspace-status completed')
  })

  it('keeps the unrestricted completion command when no grant scopes the launch', () => {
    const text = buildTaskWorkbenchDeliverInstruction(baseInput())
    expect(text).toContain('--workspace-status completed')
    expect(text).toContain('delivered: PR #<number> merged as <sha>')
  })
})

describe('buildTaskWorkbenchDeliverInstruction — merge-train staging (issue #703)', () => {
  it('hands merge, close, receipt and archive to the train and closeout', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        mergeTrain: true,
        deliveryReceipt: {
          taskKey: 'repo-1:381',
          attemptId: 'att-1',
          reviewedHead: 'aaaa111122223333444455556666777788889999'
        },
        archiveAfter: true
      })
    )
    expect(text).toContain('the peer merge train owns the merge')
    expect(text).toContain('pending merge train')
    expect(text).not.toContain('`gh pr merge')
    expect(text).not.toContain('record-merge')
    expect(text).not.toContain('gh issue close')
    expect(text).not.toContain('--workspace-status completed')
    expect(text).not.toContain('worktree archive --worktree')
    expect(text).not.toContain('delivery_archive.py create')
    expect(text).toContain('do NOT mark this workspace completed')
    expect(text).toContain('Do not close the issue: the merge is still pending')
  })

  it('keeps mergePullRequest=false irrelevant: the train owns the merge either way', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({ mergeTrain: true, mergePullRequest: false, closeIssue: false })
    )
    expect(text).toContain('the peer merge train owns the merge')
    expect(text).toContain('pending merge train')
    expect(text).not.toContain('merging was not authorized')
  })

  it('names a reconciled existing pull request without merging it', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        mergeTrain: true,
        existingPullRequest: { number: 42, url: 'https://example.test/pull/42' }
      })
    )
    expect(text).toContain('Do not merge the existing pull request #42')
    expect(text).toContain('https://example.test/pull/42')
    expect(text).not.toContain('`gh pr merge 42')
  })

  it('accepts the flag through the RPC params contract', () => {
    const params = {
      worktree: 'repo-1::/work/issue-381',
      targetBranch: 'main',
      integrationMode: 'pr',
      mergePullRequest: true,
      closeIssue: true,
      issueNumber: 381,
      archiveAfter: false,
      grant: { commit: true, pushSource: true, createPr: true },
      mergeTrain: true
    }
    expect(TaskWorkbenchDeliverInstructionParams.safeParse(params).success).toBe(true)
    expect(
      TaskWorkbenchDeliverInstructionParams.safeParse({ ...params, mergeTrain: 'yes' })
        .success
    ).toBe(false)
  })
})

describe('buildTaskWorkbenchDeliverInstruction — archived verification gate (issue #699)', () => {
  it('requires the closeout check and rerun before integration when archiveDir is known', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        deliveryReceipt: {
          taskKey: 'repo-1:381',
          attemptId: 'att-1',
          reviewedHead: 'aaaa111122223333444455556666777788889999',
          archiveDir: '/archive/issue-381-abc'
        }
      })
    )
    expect(text).toContain('swarm/delivery_closeout.py check')
    expect(text).toContain('/archive/issue-381-abc/verification.json')
    expect(text).toContain('never integrate on stale or failed verification')
  })

  it('omits the gate when the receipt carries no archiveDir', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        deliveryReceipt: {
          taskKey: 'repo-1:381',
          attemptId: 'att-1',
          reviewedHead: 'aaaa111122223333444455556666777788889999'
        }
      })
    )
    expect(text).not.toContain('delivery_closeout.py check')
  })
})

describe('buildTaskWorkbenchDeliverInstruction — archiveAfter stop-condition gating (issue #739)', () => {
  it('gates Step 8 archiving on all authorized steps succeeding and skips on stop conditions', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({ archiveAfter: true, mergePullRequest: true })
    )
    expect(text).toContain('Do not continue to a later write (including Step 7 and Step 8 / workspace archiving)')
    expect(text).toContain(
      'ONLY after every authorized step above has succeeded (including the authorized merge), Step 7 marked the workspace completed, no stop condition was triggered, and the report above is written'
    )
    expect(text).toContain('PR merge conflict / `CONFLICTING`, failing checks, or missing approval')
    expect(text).toContain('MUST skip `orca worktree archive`')
    expect(text).toContain('keep the workspace visible')
    expect(text).toContain('explain in the report why archiving was skipped')
    // Normal archive path after the report stays intact when all authorized steps succeed.
    const reportIndex = text.indexOf('Report finished / unfinished / not authorized')
    expect(reportIndex).toBeGreaterThan(-1)
    expect(text.indexOf('orca worktree archive --worktree <self> --json')).toBeGreaterThan(
      reportIndex
    )
  })

  it('clarifies archiveAfter semantics when mergePullRequest is false (PR left for review)', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({ archiveAfter: true, mergePullRequest: false, closeIssue: false })
    )
    expect(text).toContain('leaving the merge unauthorized (PR left open for review)')
    expect(text).toContain('Leaving the PR unmerged because merging was not authorized is expected, not a stop condition')
    expect(text).toContain('MUST skip `orca worktree archive`')
    expect(text).toContain('orca worktree archive --worktree <self> --json')
  })

  it('suppresses Step 8 archiving when noPullRequest leaves integration pending', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      baseInput({
        archiveAfter: true,
        grant: { commit: true, pushSource: false, createPr: false },
        mergePullRequest: false,
        closeIssue: false
      })
    )
    expect(text).not.toContain('orca worktree archive')
    expect(text).toContain('integration is still pending (no pull request was created)')
    expect(text).toContain('keep this workspace visible for human integration')
  })
})
