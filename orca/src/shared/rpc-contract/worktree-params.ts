import { z } from 'zod'
import { normalizeExecutionHostId } from '../execution-host'
import {
  EVIDENCE_ARCHIVE_MAX_REASON,
  isAbsoluteArchivePath,
  isArchiveReason
} from '../evidence-archive'
import { isTuiAgent } from '../tui-agent-config'
import type { TuiAgent } from '../tui-agent'
import { SPARSE_TASK_CHECKOUT_MODE } from '../worktree/create-types'
import {
  OptionalBoolean,
  OptionalFiniteNumber,
  OptionalPlainString,
  OptionalString,
  TriStateLinkedIssue,
  requiredString
} from './rpc-param-primitives'
import { RUNTIME_NAVIGATION_TARGETS } from '../runtime-navigation'
import { WorkspaceLinkedItemSchema } from '../workspace-linked-item-schema'
import { TaskSourceContextSchema } from '../task-source-context-schema'
import { isWorkspaceLinkedItemSourceContextMatch } from '../workspace-linked-item-source-context'

export const OptionalExecutionHostId = z
  .string()
  .transform((value, ctx) => {
    const hostId = normalizeExecutionHostId(value)
    if (!hostId) {
      ctx.addIssue({ code: 'custom', message: 'Invalid host id' })
      return z.NEVER
    }
    return hostId
  })
  .optional()

export const OptionalTuiAgent = z
  .unknown()
  .superRefine((value, ctx) => {
    if (value !== undefined && !isTuiAgent(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Unknown TUI agent' })
    }
  })
  .transform((value): TuiAgent | undefined => (isTuiAgent(value) ? value : undefined))
  .optional()

export const AutomationWorkspaceProvenanceRequest = z.object({
  automationId: z.string(),
  automationRunId: z.string(),
  dispatchToken: z.string(),
  createRequestId: z.string()
})

// Why no dispatch token (unlike automation provenance): this is a descriptive
// origin marker for sidebar filtering, not an authority grant. The host stamps
// createdAt itself so a client clock can't skew sort order.
export const CliWorkspaceProvenanceRequest = z.object({
  callerTerminalHandle: OptionalString
})

export const WorktreeListParams = z.object({
  repo: OptionalString,
  limit: OptionalFiniteNumber,
  // Why: archived rows are kept on disk forever, so an unfiltered listing can
  // hit the page cap on dead workspaces alone (#410). Filtering happens before
  // the cap, so `false` reports only live workspaces; absent/true is unchanged.
  includeArchived: OptionalBoolean
})

export const WorktreeDetectedListParams = z.object({
  repo: z
    .unknown()
    .transform((v) => (typeof v === 'string' ? v : ''))
    .pipe(z.string().min(1, 'Missing repo selector'))
})

export const WorktreeTeardownMissingTerminalsParams = WorktreeDetectedListParams.extend({
  worktreeIds: z.array(z.string().min(1)).max(10_000),
  connectionId: z.string().nullable().optional()
})

export const WorktreePsParams = z.object({
  limit: OptionalFiniteNumber,
  afterSnapshotId: z.string().min(1).max(128).nullable().optional(),
  supportsWorktreeVisibilitySourceDefaults: z.literal(true).optional()
})

export const WorktreeSortOrder = z.object({
  orderedIds: z.array(z.string())
})

export const WorktreeSelector = z.object({
  worktree: z
    .unknown()
    .transform((v) => (typeof v === 'string' ? v : ''))
    .pipe(z.string().min(1, 'Missing worktree selector'))
})

export const WorktreeActivate = WorktreeSelector.extend({
  notifyClients: OptionalBoolean,
  navigation: z.enum(RUNTIME_NAVIGATION_TARGETS).optional()
})

/**
 * Sparse checkout payload for `worktree.create`.
 *
 * `mode` is the only trigger for the task sparse contract; every other payload (including sparse
 * directories without it) keeps legacy behavior. `requiredPaths` is parsed rather than left to be
 * dropped, so a host that cannot verify the requirement refuses the create instead of returning a
 * legacy sparse success.
 */
export const WorktreeSparseCheckoutParams = z.object({
  directories: z.array(z.string()),
  presetId: OptionalString,
  mode: z.literal(SPARSE_TASK_CHECKOUT_MODE).optional(),
  requiredPaths: z.array(z.string()).optional()
})

/** Shared by WorktreeCreate and WorktreeSet so the two error messages cannot drift. */
export function assertLinkedWorkItemSourceContextMatch(
  params: {
    linkedWorkItem?: z.infer<typeof WorkspaceLinkedItemSchema> | null
    linkedTaskSourceContext?: z.infer<typeof TaskSourceContextSchema> | null
  },
  ctx: z.RefinementCtx
): void {
  if (
    params.linkedWorkItem &&
    params.linkedTaskSourceContext &&
    !isWorkspaceLinkedItemSourceContextMatch(params.linkedWorkItem, params.linkedTaskSourceContext)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Linked work item and source context identities must match'
    })
  }
}

/** The delivery's declared evidence archive (issue #109). `state: 'none'` is the explicit "this
 *  delivery has no archive", not an empty path; the caller supplies `declaredAt` because it is the
 *  moment the delivery made the claim, and a server clock would rewrite it on every replay.
 *  `verifiedAt` is null here: this is the writer path, and only a reader that checked the
 *  directory may assert a verification. */
const EvidenceArchiveDeclaration = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('directory'),
    path: z.string().refine(isAbsoluteArchivePath, {
      message: 'Evidence archive path must be absolute'
    }),
    declaredAt: z.number().finite(),
    verifiedAt: z.null().optional()
  }),
  z.object({
    state: z.literal('none'),
    reason: z.string().refine(isArchiveReason, {
      message: `Evidence archive reason must be 1-${EVIDENCE_ARCHIVE_MAX_REASON} characters on one line`
    }),
    declaredAt: z.number().finite()
  })
])

export const WorktreeSet = WorktreeSelector.extend({
  // Why: '' is the blanking contract — "fall back to the branch/folder name".
  // OptionalString coerced it to undefined, so on remote/SSH hosts clearing the
  // name was dropped here and the old name came back on the next refresh.
  displayName: OptionalPlainString,
  // Why: empty comments are meaningful metadata updates, so use the plain
  // string parser instead of OptionalString's empty-as-undefined behavior.
  comment: OptionalPlainString,
  // Why nullable: `null` is the explicit clear back to "nobody declared anything"; omitting the
  // field would be indistinguishable from leaving an existing declaration untouched.
  evidenceArchive: EvidenceArchiveDeclaration.nullable().optional(),
  linkedIssue: TriStateLinkedIssue,
  linkedPR: TriStateLinkedIssue,
  suppressedGitHubPR: z.number().int().positive().nullable().optional(),
  linkedLinearIssue: z.union([z.string(), z.null()]).optional(),
  linkedLinearIssueWorkspaceId: z.union([z.string(), z.null()]).optional(),
  linkedLinearIssueOrganizationUrlKey: z.union([z.string(), z.null()]).optional(),
  linkedGitLabMR: TriStateLinkedIssue,
  linkedGitLabIssue: TriStateLinkedIssue,
  linkedBitbucketPR: TriStateLinkedIssue,
  linkedAzureDevOpsPR: TriStateLinkedIssue,
  linkedGiteaPR: TriStateLinkedIssue,
  linkedWorkItem: WorkspaceLinkedItemSchema.nullable().optional(),
  linkedTaskSourceContext: TaskSourceContextSchema.nullable().optional(),
  isArchived: OptionalBoolean,
  isUnread: OptionalBoolean,
  isPinned: OptionalBoolean,
  sortOrder: OptionalFiniteNumber,
  manualOrder: OptionalFiniteNumber,
  lastActivityAt: OptionalFiniteNumber,
  createdAt: OptionalFiniteNumber,
  sparseDirectories: z.array(z.string()).optional(),
  sparseBaseRef: OptionalString,
  sparsePresetId: OptionalString,
  baseRef: OptionalString,
  workspaceStatus: OptionalString,
  pushTarget: z
    .object({
      remoteName: z.string(),
      branchName: z.string(),
      remoteUrl: OptionalString
    })
    .nullable()
    .optional(),
  diffComments: z.array(z.unknown()).optional(),
  mobileDiffReview: z.unknown().optional(),
  parentWorktree: OptionalString,
  noParent: OptionalBoolean
}).superRefine((params, ctx) => {
  assertLinkedWorkItemSourceContextMatch(params, ctx)
  if (params.parentWorktree && params.noParent === true) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Choose either --parent-worktree or --no-parent, not both.'
    })
  }
})

export const WorktreeRemove = WorktreeSelector.extend({
  hostId: OptionalExecutionHostId,
  force: OptionalBoolean,
  // Why (#11960): the CLI's --force is an unambiguous force affordance, but the
  // desktop sets `force` for an ordinary confirmed delete too, so the PTY-stop
  // waiver travels on its own field.
  allowUnverifiedPtyStop: OptionalBoolean,
  runHooks: OptionalBoolean,
  // Why (#19334): a failed archive hook blocks removal. This waives that refusal and is recorded
  // in the result; it is NOT `force`, and it does not decide whether the hook runs.
  allowFailedArchiveHook: OptionalBoolean
})

export const WorktreeForceDeleteBranch = WorktreeSelector.extend({
  hostId: OptionalExecutionHostId,
  branchName: z
    .unknown()
    .transform((v) => (typeof v === 'string' ? v : ''))
    .pipe(z.string().min(1, 'Missing branch name')),
  expectedHead: z
    .unknown()
    .transform((v) => (typeof v === 'string' ? v : ''))
    .pipe(z.string().min(1, 'Missing expected branch head'))
})

export const WorktreeResolvePrBase = z.object({
  repo: z
    .unknown()
    .transform((v) => (typeof v === 'string' ? v : ''))
    .pipe(z.string().min(1, 'Missing repo selector')),
  prNumber: z
    .unknown()
    .transform((v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0))
    .pipe(z.number().int().positive('Missing PR number')),
  headRefName: OptionalString,
  baseRefName: OptionalString,
  isCrossRepository: OptionalBoolean
})

export const WorktreeResolveMrBase = z.object({
  repo: z
    .unknown()
    .transform((v) => (typeof v === 'string' ? v : ''))
    .pipe(z.string().min(1, 'Missing repo selector')),
  mrIid: z
    .unknown()
    .transform((v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0))
    .pipe(z.number().int().positive('Missing MR number')),
  sourceBranch: OptionalString,
  targetBranch: OptionalString,
  isCrossRepository: OptionalBoolean
})

/** M4: which repo's task-create journal to inspect, and how many attempts to look at.
 *  Why in the shared contract: `orca worktree create-status` is a public CLI call, so its params
 *  are a client-facing wire shape and belong in the RPC catalog rather than main-only code. */
export const WorktreeCreateStatusParams = z.object({
  repo: requiredString('Missing repo selector'),
  limit: z.number().int().positive().max(50).optional()
})
