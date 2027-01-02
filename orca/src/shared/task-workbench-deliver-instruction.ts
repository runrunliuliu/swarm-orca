import { z } from 'zod'
import type { TuiAgent } from './tui-agent'

export type TaskWorkbenchDeliverIntegrationMode = 'pr' | 'local-merge' | 'squash'

/** Existing `LaunchSource` values only; D1 forbids adding one. */
export type TaskWorkbenchDeliverSource = 'task_page' | 'sidebar'

/**
 * The write authorization a delivery launch carries (issue #699 AD4). Absent
 * means the unrestricted manual semantics this instruction always had; a
 * present grant scopes every write step — an auto-evolve background launch
 * always passes the policy's effective `allow` set here so a partial or
 * check-only grant can never receive an unrestricted write prompt.
 */
export type TaskWorkbenchDeliverGrant = {
  /** May the delivery create commits (required by local-merge/squash shaping). */
  commit: boolean
  /** May the delivery push the source branch. */
  pushSource: boolean
  /** May the delivery create a pull request. */
  createPr: boolean
  /** Issue #728: provenance for `commit: true` — set only by the manual
   *  Deliver confirmation's operator tick. An automatic launch's identical
   *  `commit: true` grant never carries it, so the instruction's provenance
   *  line (and the worktree-delivery SKILL's dirty-tree exception) can tell
   *  the two apart. Meaningless unless `commit` is true. */
  operatorCommitOptIn?: boolean
}

/** An open pull request the pre-check already reconciled to this change
 *  (head SHA + target branch verified); named so merge/update steps reuse it
 *  instead of creating a duplicate. */
export type TaskWorkbenchDeliverExistingPullRequest = {
  number: number
  url: string
}

export type TaskWorkbenchDeliverInput = {
  /** The workspace being delivered — never the primary checkout. */
  worktreeId: string
  /** Required; already validated by the caller's form. */
  targetBranch: string
  integrationMode: TaskWorkbenchDeliverIntegrationMode
  /** Whether merging the PR was authorized (§7.12 D1). Off means: create the PR,
   *  stop, and report the merge as not authorized. */
  mergePullRequest: boolean
  /** Whether closing the task's issue was authorized. Only meaningful together
   *  with `issueNumber`: without a number there is nothing to close and the
   *  instruction says so instead of guessing one. */
  closeIssue: boolean
  /** The page's own item number, taken from the view (A3). Never derived here. */
  issueNumber?: number
  /** Whether archiving the workspace became part of the delivery (issue #49).
   *  Tick means: the agent archives itself, last, after it reported. Unticked
   *  means the agent must not archive at all. */
  archiveAfter: boolean
  /** Optional deployment evidence archive root (`worktree-delivery` §5). Never
   *  guessed from disk. When provided, delivery registers the evidence archive
   *  through `delivery_archive.py` and writes its `archived: ...` line on a
   *  second line of the Step 7 comment; when omitted, delivery must report the
   *  missing archive root under Unfinished instead of silently skipping §5. */
  archiveRoot?: string
  /** The confirmation's optional model override for this one launch (issue
   *  #244). `undefined` means the field was not offered (the resolved agent
   *  has no catalog model flag); a string — including `''` — is the reader's
   *  authoritative choice and becomes the persisted `deliveryModels` default. */
  model?: string
  /** The agent whose catalog supplied `model` (issue #244). The launcher
   *  re-resolves the agent at submit, and detections can change while the
   *  popover is open; a value that belongs to another agent's model namespace
   *  is dropped instead of launched or persisted. */
  modelAgent?: TuiAgent
  /** The agent the confirmation's picker submitted (issue #250). It must still
   *  be detected and enabled on the executing host at submit time; a stale pick
   *  fails with `agent-unavailable` instead of silently launching another
   *  agent. Absent means "use the launcher's own resolution". */
  agent?: TuiAgent
  /** Present only for a delivery launched from an accepted Auto Evolve review. */
  deliveryReceipt?: {
    taskKey: string
    attemptId: string
    reviewedHead: string
    /** The accepted attempt's evidence archive directory (issue #699): the
     *  delivery agent's `verification.json` lives at `<archiveDir>/
     *  verification.json`, so the pre-integration closeout check can name it. */
    archiveDir?: string
    /** Present only when the operator explicitly confirmed delivering a
     *  workspace whose live HEAD moved after the accepted review (issue #381). */
    liveHead?: string
  }
  /** Write authorization for this launch (issue #699). Absent keeps the
   *  unrestricted manual semantics; a grant scopes commit/push/PR creation. */
  grant?: TaskWorkbenchDeliverGrant
  /** A pre-checked existing pull request this delivery must reuse or update
   *  rather than duplicate (issue #699). */
  existingPullRequest?: TaskWorkbenchDeliverExistingPullRequest
  /** Issue #703 AD8: the merge step belongs to the peer Merge Train. The
   *  agent still verifies, shapes and opens/updates the PR, but must not
   *  merge, close the issue, record a merge receipt, mark the workspace
   *  completed or archive — the train's journal write-back and the AD5
   *  closeout own all of that after the hosted merge lands. */
  mergeTrain?: boolean
  source: TaskWorkbenchDeliverSource
}

/**
 * How each integration mode shapes the change on the source branch. The PR rule
 * is not per mode (it is unconditional in the instruction below): every mode
 * reaches the target branch through a pull request, and the mode only decides
 * the history the PR carries.
 */
const INTEGRATION_MODE_COPY: Record<TaskWorkbenchDeliverIntegrationMode, string> = {
  pr: 'pr (leave the source branch for review; the PR carries it as it is)',
  'local-merge': 'local-merge (the PR carries a merge of the source branch into the target branch)',
  squash: 'squash (the PR carries the change as one squashed commit on the target branch)'
}

/**
 * The fixed delivery instruction. English and code-owned on purpose: it is a
 * hand-off to an agent, not localized interface copy.
 *
 * Since §7.12 it is a pipeline with an end (§5 of the plan): verify (+ scoped review
 * only on HEAD drift or explicit request) →
 * integrate through a PR → merge when authorized → close the issue when
 * authorized → mark the workspace completed → report. One rule survives from
 * §7.11.3: every mode goes through a pull request (never a direct push, never
 * the primary checkout) — unless the launch's `grant` says PR creation was not
 * authorized, in which case the instruction scopes the delivery to the
 * authorized writes instead of demanding a PR (issue #699).
 *
 * Since issue #49 the archive is the agent's own last step, and only when the
 * operator ticked it: the old "Orca archives after it observes the completed
 * fact" intent lived in renderer memory, was consumed only by a mounted task
 * page, and was lost on a reload or a sidebar-started delivery — i.e. the tick
 * silently did nothing. Running it from the delivery session itself removes
 * that dependency on a mounted panel; report first, archive second.
 *
 * Unauthorized steps are absent, and the instruction says they are absent: an
 * unticked merge, issue close or archive must stop and be reported as "not
 * authorized", not silently performed because the sentence was merely omitted.
 */
export function buildTaskWorkbenchDeliverInstruction(
  input: TaskWorkbenchDeliverInput & {
    workspaceLabel?: string
    attention?: readonly string[]
  }
): string {
  const {
    worktreeId,
    targetBranch,
    integrationMode,
    mergePullRequest,
    closeIssue,
    issueNumber,
    archiveAfter,
    archiveRoot,
    deliveryReceipt,
    grant,
    existingPullRequest,
    mergeTrain,
    workspaceLabel,
    attention
  } = input
  const mergeTrainStaged = mergeTrain === true
  const normalizedArchiveRoot = archiveRoot?.trim() || undefined
  const workspace = workspaceLabel?.trim() ? `${workspaceLabel.trim()} (${worktreeId})` : worktreeId
  const issue = `#${issueNumber ?? '<n>'}`
  // Issue #699: a grant scopes the write steps. `undefined` keeps the
  // unrestricted manual text byte-identical; a present grant replaces the
  // unconditional PR mandate and names every unauthorized write explicitly.
  const createPrAuthorized = grant?.createPr !== false
  const pushSourceAuthorized = grant?.pushSource !== false
  const commitAuthorized = grant?.commit !== false
  const scopedGrant = grant !== undefined
  const noPullRequest = scopedGrant && !createPrAuthorized && !existingPullRequest
  // The completion comment states only what this delivery was authorized to do;
  // an unticked close must not be reported as closed. A scoped grant without
  // PR creation has no pull request at all, so the comment must not promise
  // one either (issue #699).
  const issuePart =
    mergeTrainStaged || !(closeIssue && issueNumber !== undefined && !noPullRequest)
      ? ''
      : `; issue ${issue} closed`
  // Same rule for the merge: the template must not claim a merge the operator
  // did not authorize, even though the agent is told to adjust it to the facts.
  const deliveredComment = mergeTrainStaged
    ? `delivered: PR #<number> pending merge train${issuePart}`
    : noPullRequest
      ? `delivery verified in place; integration pending (no pull request authorized)${issuePart}`
      : mergePullRequest
        ? `delivered: PR #<number> merged as <sha>${issuePart}`
        : `delivered: PR #<number> (merge not authorized)${issuePart}`
  const evidenceArchiveGuidance = normalizedArchiveRoot
    ? `Evidence archive (worktree-delivery §5): register the delivery evidence under \`${normalizedArchiveRoot}\` with \`python3 -B swarm/delivery_archive.py create --root "${normalizedArchiveRoot}" ...\` (or \`delivery_archive.py none --root "${normalizedArchiveRoot}" ... --reason "<why>"\` when no evidence archive applies; if a prior Coordinator run wrote files into a subdirectory without registering in \`${normalizedArchiveRoot}/index.jsonl\`, pass its report and evidence files into \`create\`). Place the returned \`archived: ...\` declaration on its own second line after the \`delivered: ...\` line in Step 7's \`--comment\` (never appended on the same line with \`;\`), and read the comment back with \`orca worktree show --worktree <self> --json\`.`
    : 'Evidence archive (worktree-delivery §5): no evidence archive root was supplied by this launch. Do not guess a root from disk and do not treat workspace archiving (`isArchived`) as an evidence archive; if the worktree comment already carries an `archived: ...` line, preserve it on its own second line after the `delivered: ...` line instead of overwriting it, and report the missing evidence archive root / `delivery_archive.py` registration gap under Unfinished.'
  // Issue #332: an Auto Evolve delivery owes the ledger its merge outcome, so
  // the accepted item can move from "accepted, pending delivery" to merged (or
  // stay visibly pending) instead of going silent. The step sits before the
  // report and the archive: the merge outcome is already known by then, and a
  // delivery that never produced a pull request records nothing and says so.
  // The script path comes from the control-plane configuration, never from
  // the target repository — `swarm/` is not assumed to exist there.
  const writeback = deliveryReceipt && !mergeTrainStaged
    ? [
        '',
        'Auto Evolve receipt: after the PR outcome is known and before reporting or archiving, record it against the accepted attempt.',
        'Use the center script from ORCA_AUTO_EVOLVE_CENTER or, when unset, scriptPath in $ORCA_USER_DATA_PATH/auto-evolve-center.json. Use auto_evolve_record.py beside that script as RECORDER. Never guess paths or supply --state-dir.',
        `Run python3 -B "$RECORDER" record-merge --task-key "${deliveryReceipt.taskKey}" --attempt-id "${deliveryReceipt.attemptId}" --reviewed-head "${deliveryReceipt.reviewedHead}" --pr-url "<PR URL>" --commit "<verified merge SHA>"`,
        'For an unmerged PR replace --commit and its value with --not-merged. If no PR exists, the reviewed head does not match, configuration is unavailable or recording fails, report the missing receipt under Unfinished.'
      ]
    : []
  const reviewedHeadNormalized = deliveryReceipt?.reviewedHead.trim().toLowerCase() ?? ''
  const liveHeadRaw = deliveryReceipt?.liveHead?.trim() ?? ''
  const liveHeadNormalized = liveHeadRaw.toLowerCase()
  const hasHeadDrift =
    deliveryReceipt !== undefined &&
    liveHeadNormalized !== '' &&
    liveHeadNormalized !== reviewedHeadNormalized
  const integrateStep = (() => {
    if (!scopedGrant || createPrAuthorized) {
      return '3. Integrate only through a pull request against the target branch. This is unconditional in every integration mode: never push the target branch directly. Never write the primary checkout.'
    }
    if (existingPullRequest) {
      // A reconciled PR is the integration vehicle even when creating one was
      // not authorized: the merge step below acts on it, so "a human
      // integrates it later" would contradict step 5 (issue #699).
      return `3. Do not create a pull request: creating one was not authorized, and a reconciled pull request already exists — #${existingPullRequest.number} (${existingPullRequest.url}). Reuse it; never open a duplicate. ${pushSourceAuthorized ? 'You may push the source branch to update it.' : 'Do not push the source branch.'} Never push the target branch directly. Never write the primary checkout.`
    }
    return pushSourceAuthorized
      ? '3. Do not create a pull request: creating one was not authorized. You may push the source branch so a human can open the PR later, but do not open it yourself. Never push the target branch directly. Never write the primary checkout.'
      : '3. Do not create a pull request and do not push the source branch: neither was authorized. Verify the change in place and report it; a human integrates it later. Never push the target branch directly. Never write the primary checkout.'
  })()
  const modeStep = !scopedGrant || createPrAuthorized
    ? '4. The integration mode only decides how the change is shaped on the source branch; pr leaves the branch for review, and local-merge or squash deliver that history shape through the pull request. If the requested mode cannot be honoured inside this rule, stop and report that instead of improvising, writing the primary checkout, or pushing the target branch directly.'
    : '4. No new pull request is created, so the integration mode does not apply; do not reshape the source branch to satisfy it.'
  const mergeStep = (() => {
    if (mergeTrainStaged) {
      const prRef = existingPullRequest ? ` #${existingPullRequest.number}` : ''
      const prUrl = existingPullRequest ? ` (${existingPullRequest.url})` : ''
      return `5. Do not merge the${prRef ? ' existing' : ''} pull request${prRef}${prUrl}: the peer merge train owns the merge for this delivery. Leave the pull request open, targeting ${targetBranch}, with the reviewed head as its head — do not merge it yourself, do not close the issue and do not record a merge receipt. Verify the pull request is open and mergeable, report the merge as pending the merge train, then continue with the authorized steps below.`
    }
    if (noPullRequest) {
      return mergePullRequest
        ? '5. No pull request exists to merge: creating one was not authorized, so merging cannot run. Do not run `gh pr merge`; report the merge as pending human integration, then continue with the authorized steps below.'
        : '5. Do not merge: there is no pull request and merging was not authorized. Report it as not authorized, then continue with the authorized steps below.'
    }
    if (!mergePullRequest) {
      return '5. Do not merge the pull request: merging was not authorized. Do not run `gh pr merge`; report the merge as not authorized, then continue with the authorized steps below.'
    }
    const prRef = existingPullRequest ? ` #${existingPullRequest.number}` : ''
    const prUrl = existingPullRequest ? ` (${existingPullRequest.url})` : ''
    return `5. Merge the${prRef ? ' existing' : ''} pull request${prRef}${prUrl}: \`gh pr merge ${existingPullRequest ? String(existingPullRequest.number) : '<number>'} ${mergeFlag(integrationMode)}\`. Afterwards verify that the pull request reports \`merged\` and that the target branch moved. If checks fail, the pull request conflicts, or an approval is required, stop here and report it; do not retry the merge.`
  })()
  const grantFacts = scopedGrant
    ? [
        `Write authorization for this launch: commit ${commitAuthorized ? 'authorized' : 'NOT authorized — do not create commits'}, push source branch ${pushSourceAuthorized ? 'authorized' : 'NOT authorized — do not push'}, create pull request ${createPrAuthorized ? 'authorized' : 'NOT authorized — do not open a PR'}.`,
        // Issue #728: the dirty-tree commit exception in worktree-delivery
        // SKILL §1 keys on this provenance line, not on the grant booleans an
        // automatic launch can print identically.
        ...(commitAuthorized && grant?.operatorCommitOptIn === true
          ? [
              'Commit authorization provenance: the operator ticked the commit option in the manual Deliver confirmation for this launch.'
            ]
          : [])
      ]
    : []
  // Issue #699: a receipt that names the attempt's archive directory also
  // owes the closeout verification check before integration — stale or
  // broken evidence is re-run and re-recorded, never integrated around.
  const verificationGate =
    deliveryReceipt?.archiveDir === undefined
      ? ''
      : ` Before integrating or merging, prove the archived verification still covers this HEAD: run \`python3 -B swarm/delivery_closeout.py check --repo . --verification "${deliveryReceipt.archiveDir}/verification.json"\`. If \`data.reusable\` is not true, re-run the commands it names — or every covered command when it cannot enumerate them — append the fresh records with \`record --out "${deliveryReceipt.archiveDir}/verification.json"\`, re-run \`check\`, and stop if it still fails: never integrate on stale or failed verification.`
  const archiveAuthorized = archiveAfter && !mergeTrainStaged && !noPullRequest
  const lines = [
    "Run the worktree-delivery flow for this workspace. Treat this as the operator's delivery request.",
    '',
    `Workspace: ${workspace}`,
    `Target branch: ${targetBranch}`,
    `Integration mode: ${INTEGRATION_MODE_COPY[integrationMode]}`,
    ...(normalizedArchiveRoot ? [`Evidence archive root: ${normalizedArchiveRoot}`] : []),
    ...(existingPullRequest
      ? [`Existing pull request: #${existingPullRequest.number} — ${existingPullRequest.url}`]
      : []),
    ...(hasHeadDrift
      ? [
          `Reviewed HEAD: ${deliveryReceipt.reviewedHead}`,
          `Current HEAD: ${liveHeadRaw} (moved after review; operator confirmed delivering from current HEAD)`
        ]
      : []),
    // Why an explicit substitution rule: `<self>` is this instruction's own
    // placeholder, not a CLI alias (`selectors.ts` knows only active/current),
    // so an agent that types the angle brackets literal gets a lookup failure.
    'Wherever a step says `<self>`, use the workspace id printed above, prefixed with `id:` (`id:<repoId>::<path>`); never the angle brackets.',
    '',
    ...grantFacts,
    ...(grantFacts.length > 0 ? [''] : []),
    '1. Read swarm/skills/worktree-delivery/SKILL.md in full before acting.',
    hasHeadDrift
      ? `2. Verify the change in this workspace: run the relevant tests and inspect the actual diff. Because HEAD moved after the accepted review (${deliveryReceipt.reviewedHead.slice(0, 8)} -> ${liveHeadRaw.slice(0, 8)}), explicitly review and verify all incremental changes in \`${deliveryReceipt.reviewedHead}..HEAD\` before integrating or merging, including an independent review of that increment.${verificationGate}`
      : `2. Verify the change in this workspace: run the relevant tests and inspect the actual diff.${verificationGate}`,
    integrateStep,
    modeStep,
    '',
    'Authorized follow-up steps, in this order:',
    mergeStep,
    mergeTrainStaged
      ? '6. Do not close the issue: the merge is still pending with the merge train, so there is no delivered outcome to close on yet. The post-merge closeout owns the issue close. Report the pending outcome instead of closing.'
      : closeIssue
        ? noPullRequest
          ? '6. Do not close the issue: with no pull request the integration is still pending, so there is no delivered outcome to close on. Report the pending outcome instead of closing.'
          : issueNumber === undefined
            ? '6. Do not close the issue: this page carries no issue number, so closing it was not authorized. Report it as not authorized.'
            : `6. Close the issue: \`gh issue close ${issue} --comment "delivered in <sha> via PR #<number>"\`. If the pull request already closed it (a \`Closes ${issue}\` body), only verify that it is closed and do not write a second comment.`
        : `6. Do not close the issue${issueNumber === undefined ? '' : ` ${issue}`}: closing it was not authorized. Report it as not authorized.`,
    ...writeback,
    mergeTrainStaged || noPullRequest
      ? `7. Integration is still pending, so do NOT mark this workspace completed and do NOT change its workspace status.${mergeTrainStaged ? ' The merge train owns the merge and the post-merge closeout owns the evidence archive, the workspace archive and the final comment — do not run `delivery_archive.py` or `worktree archive` yourself.' : ''} Update only the comment so the pending outcome is visible: \`orca worktree set --worktree <self> --comment "${deliveredComment}"\` (adjust the comment to what actually happened). This is the only place delivery writes the completion record. ${mergeTrainStaged ? '' : evidenceArchiveGuidance}`
      : `7. Once every authorized step above has finished, mark this workspace completed: \`orca worktree set --worktree <self> --workspace-status completed --comment "${deliveredComment}"\` (adjust the comment to what actually happened). This is the only place delivery writes the completion state. ${evidenceArchiveGuidance}`,
    '',
    "Stop conditions: if any authorized step fails, stop at that step. Do not continue to a later write (including Step 7 and Step 8 / workspace archiving). Never use --force, never change branch protection, and never stash, reset, clean or delete the operator's work.",
    'Report finished / unfinished / not authorized as three separate sections, naming what already happened.',
    '',
    archiveAuthorized
      ? 'Do not remove, stop terminals or delete anything. Archiving the workspace after your report is the only cleanup this delivery performs, and only when every authorized step succeeded without triggering any stop condition.'
      : archiveAfter && noPullRequest && !mergeTrainStaged
        ? 'Do not archive, remove, stop terminals or delete anything: integration is still pending (no pull request was created), so keep this workspace visible for human integration even though archiveAfter was requested.'
        : 'Do not archive, remove, stop terminals or delete anything. A human clicks Archive as the last step, after your report.'
  ]
  if (archiveAuthorized) {
    lines.push(
      '',
      mergePullRequest
        ? '8. The operator asked for the archive, so do this as the very last step, ONLY after every authorized step above has succeeded (including the authorized merge), Step 7 marked the workspace completed, no stop condition was triggered, and the report above is written: `orca worktree archive --worktree <self> --json`. If any authorized step failed, triggered a stop condition (for example: PR merge conflict / `CONFLICTING`, failing checks, or missing approval), or left an authorized step under Unfinished, you MUST skip `orca worktree archive`, keep the workspace visible so the issue can be resolved, and explain in the report why archiving was skipped. Archiving only hides the workspace row — the checkout, its Git registration, its metadata, its terminals and its recorded trace stay — and `orca worktree unarchive` restores the row. If the archive fails, say so in the report; do not retry it, and do not treat the delivery as unfinished because of it.'
        : '8. The operator asked for the archive while leaving the merge unauthorized (PR left open for review), so do this as the very last step, ONLY after every authorized step above has succeeded (the PR is created or updated and verified), Step 7 marked the workspace completed, no stop condition was triggered, and the report above is written: `orca worktree archive --worktree <self> --json`. Leaving the PR unmerged because merging was not authorized is expected, not a stop condition; however, if creating/pushing the PR or any other authorized step failed, triggered a stop condition (for example: failing verification or checks, PR conflict / `CONFLICTING`, or missing approval), or left an authorized step under Unfinished, you MUST skip `orca worktree archive`, keep the workspace visible so the issue can be resolved, and explain in the report why archiving was skipped. Archiving only hides the workspace row — the checkout, its Git registration, its metadata, its terminals and its recorded trace stay — and `orca worktree unarchive` restores the row. If the archive fails, say so in the report; do not retry it, and do not treat the delivery as unfinished because of it.'
    )
  }
  if (attention && attention.length > 0) {
    lines.push('', 'Facts from the workbench (stated only; nothing was stashed, reset or deleted):')
    for (const fact of attention) {
      lines.push(`- ${fact}`)
    }
  }
  return lines.join('\n')
}

/** The history shape the merge produces on the target branch. The integration
 *  mode names the shape, so it also names the flag; `pr` keeps the merge commit
 *  GitHub would create for a merge, which is the mode's own wording. */
function mergeFlag(integrationMode: TaskWorkbenchDeliverIntegrationMode): string {
  return integrationMode === 'squash' ? '--squash' : '--merge'
}

// ---------------------------------------------------------------------------
// `taskWorkbench.deliverInstruction` wire contract (issue #699 AD4)
// ---------------------------------------------------------------------------

export const TASK_WORKBENCH_DELIVER_INSTRUCTION_RPC = 'taskWorkbench.deliverInstruction'

const DeliverInstructionReceipt = z
  .object({
    taskKey: z.string().min(1).max(256),
    attemptId: z.string().min(1).max(256),
    reviewedHead: z.string().min(1).max(128),
    archiveDir: z.string().min(1).max(1024).optional(),
    liveHead: z.string().min(1).max(128).optional()
  })
  .strict()

const DeliverInstructionGrant = z
  .object({
    commit: z.boolean(),
    pushSource: z.boolean(),
    createPr: z.boolean()
    // `operatorCommitOptIn` is deliberately absent: strict() rejects it, so no
    // RPC caller — including the automatic launch — can forge the manual
    // tick's provenance. Only the renderer-local builder path may carry it.
  })
  .strict()

const DeliverInstructionExistingPr = z
  .object({
    number: z.number().int().positive(),
    url: z.string().min(1).max(2048)
  })
  .strict()

/**
 * The instruction-affecting subset of {@link TaskWorkbenchDeliverInput} plus
 * the builder-only extras (`workspaceLabel`, `attention`). `worktree` is the
 * bare worktree id (`<repoId>::<path>`); the host resolves the archive root
 * itself and never trusts a client-supplied path. `archiveRoot`, `agent`,
 * `model` and `modelAgent` are launch concerns, not instruction text, so they
 * are deliberately absent from this contract.
 */
export const TaskWorkbenchDeliverInstructionParams = z
  .object({
    worktree: z.string().min(1).max(1024),
    targetBranch: z.string().min(1).max(512),
    integrationMode: z.enum(['pr', 'local-merge', 'squash']),
    mergePullRequest: z.boolean(),
    closeIssue: z.boolean(),
    issueNumber: z.number().int().positive().optional(),
    archiveAfter: z.boolean(),
    deliveryReceipt: DeliverInstructionReceipt.optional(),
    // Required (issue #699): this RPC exists for non-renderer callers such as
    // the auto-evolve background launch. An omitted grant must fail schema
    // validation instead of silently falling back to the unrestricted manual
    // semantics the renderer-local builder keeps for `grant === undefined`.
    grant: DeliverInstructionGrant,
    existingPullRequest: DeliverInstructionExistingPr.optional(),
    mergeTrain: z.boolean().optional(),
    workspaceLabel: z.string().min(1).max(512).optional(),
    attention: z.array(z.string().min(1).max(2048)).max(32).optional()
  })
  .strict()

export type TaskWorkbenchDeliverInstructionResult = {
  instruction: string
}
