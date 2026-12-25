import { getWorktreeExecutionHostId } from '../../../../shared/execution-host'
import { projectGroupIdFromRepoId } from '../../../../shared/folder-workspace-worktree'
import { getLinearOrganizationUrlKeyFromIssueUrl } from '../../../../shared/linear/links'
import type { Repo } from '../../../../shared/repo-types'
import type { TaskSourceContext } from '../../../../shared/task-source-context'
import type { Worktree } from '../../../../shared/worktree/types'
import {
  linearScopeMatchScore,
  normalizeLinearIdentifier
} from '../linear-issue-workspace-attachment'
import { providerIdentityAgreesWithTask, worktreeLinksTaskItem } from './task-workbench-identity'
import { aggregateClaims, type TaskWorkbenchRowAgent } from './task-workbench-row-activity'
import { taskListSourceFromKey } from './task-list-source-label'

/** One agent bound to a row, tagged with the workspace that owns it so the
 *  list can expand per-agent state without a second lookup. */
export type TaskListRowAgent = TaskWorkbenchRowAgent & { workspaceId: string }

export type TaskTracker = {
  context: TaskSourceContext | null
  title: string
  closed: boolean
  open: () => void
  create: () => void
} & (
  | {
      provider: 'github' | 'gitlab' | 'gitea'
      repoId: string
      type: 'issue' | 'pr' | 'mr'
      number: number
    }
  | { provider: 'linear'; identifier: string; workspaceId?: string; url: string }
  | { provider: 'jira'; identifier: string; siteId?: string }
)

export type TaskListRow = {
  key: string
  title: string
  source: string
  /** The tracker item loaded on this page, when it is there. A row whose
   *  tracker is on another page or filtered out keeps `tracker: null` but still
   *  reports `linked: true`, so it is a task, not a "no tracker" workspace. */
  tracker: TaskTracker | null
  /** Whether any workspace carries a provider link. `◇` and the no-tracker
   *  filter read this, not `tracker`, so an off-page task keeps its source. */
  linked: boolean
  workspaces: Worktree[]
  archived: boolean
  group: 'needs-you' | 'working' | 'delivered'
  dot: NonNullable<ReturnType<typeof aggregateClaims>>['dotState'] | 'idle'
  agentCount: number
  /** Agents currently running a turn (`dotState === 'working'`), so the row
   *  can show "6 agents · 2 running" instead of one flat count. */
  runningCount: number
  /** Every agent on the row's workspaces, with its owning workspace id. */
  agents: TaskListRowAgent[]
  /** Longest current-turn duration among running agents, or null when none
   *  is running. Not a span across finished turns. */
  activeMs: number | null
  /** Most recent activity evidence: a workspace's `lastActivityAt` or an
   *  agent's finish/state-change/start stamp (a running agent counts as now).
   *  Null only when the row has no workspaces and no timed agents. */
  lastActiveAt: number | null
  /** Repo display name for the primary workspace's project, when the repo is
   *  known. Folder workspaces have no repo entry and stay null. */
  projectName: string | null
  /** Primary workspace branch, kept visible on tracker-less rows. */
  branch: string | null
  /** The primary workspace is the repo's main working tree, so a tracker-less
   *  row can say "Main workspace" instead of echoing `main` as its title. */
  isMainWorktree: boolean
  /** One-line fallback for rows without a tracker title: the first reported
   *  agent task, then the workspace comment. Null when neither exists. */
  summary: string | null
}

function trackerKey(item: TaskTracker): string {
  switch (item.provider) {
    case 'github':
    case 'gitlab':
    case 'gitea':
      return `${item.provider}:${item.type}:${item.number}`
    case 'linear':
      return `linear:${normalizeLinearIdentifier(item.identifier)}`
    case 'jira':
      return `jira:${item.identifier.toUpperCase()}`
  }
}

function linkKeys(w: Worktree): Set<string> {
  const keys = new Set<string>()
  if (w.linkedIssue) {
    keys.add(`github:issue:${w.linkedIssue}`)
  }
  if (w.linkedPR) {
    keys.add(`github:pr:${w.linkedPR}`)
  }
  if (w.linkedGitLabIssue) {
    keys.add(`gitlab:issue:${w.linkedGitLabIssue}`)
  }
  if (w.linkedGitLabMR) {
    keys.add(`gitlab:mr:${w.linkedGitLabMR}`)
  }
  const link = w.linkedWorkItem
  if (link?.provider === 'github' || link?.provider === 'gitlab') {
    keys.add(`${link.provider}:${link.type}:${link.number}`)
  }
  const linear = normalizeLinearIdentifier(w.linkedLinearIssue ?? link?.linearIdentifier)
  if (linear) {
    keys.add(`linear:${linear}`)
  }
  if (link?.provider === 'jira' && link.jiraIdentifier) {
    keys.add(`jira:${link.jiraIdentifier.toUpperCase()}`)
  }
  // Why: the union is every non-archived workspace, including providers this
  // page has no collector for. Without a key these workspaces would be neither
  // a tracker row nor a local row, so they would silently disappear.
  if (w.linkedBitbucketPR) {
    keys.add(`bitbucket:pr:${w.linkedBitbucketPR}`)
  }
  if (w.linkedAzureDevOpsPR) {
    keys.add(`azure:pr:${w.linkedAzureDevOpsPR}`)
  }
  if (w.linkedGiteaPR) {
    keys.add(`gitea:pr:${w.linkedGiteaPR}`)
  }
  return keys
}

function matchesScope(item: TaskTracker, w: Worktree): boolean {
  const source = w.linkedTaskSourceContext
  const identity = source?.providerIdentity
  if (source && (source.provider !== item.provider || source.hostId !== item.context?.hostId)) {
    return false
  }
  if (item.provider === 'jira') {
    return !!item.siteId && identity?.provider === 'jira' && identity.siteId === item.siteId
  }
  if (item.provider === 'linear') {
    return (
      linearScopeMatchScore({
        issueWorkspaceId: item.workspaceId,
        worktreeWorkspaceId:
          w.linkedLinearIssueWorkspaceId ??
          (identity?.provider === 'linear' ? identity.workspaceId : null),
        issueOrganizationUrlKey: getLinearOrganizationUrlKeyFromIssueUrl(item.url),
        worktreeOrganizationUrlKey: w.linkedLinearIssueOrganizationUrlKey
      }) !== null
    )
  }
  const worktree = { ...w, worktreeId: w.id }
  const provider = item.context?.providerIdentity ?? null
  return item.provider === 'github'
    ? worktreeLinksTaskItem(
        worktree,
        { type: item.type === 'issue' ? 'issue' : 'pr', number: item.number },
        provider
      )
    : providerIdentityAgreesWithTask(worktree, provider)
}

export function projectTaskList(
  trackers: readonly TaskTracker[],
  worktrees: readonly Worktree[],
  repos: ReadonlyMap<string, Repo>,
  agents: ReadonlyMap<string, readonly TaskWorkbenchRowAgent[]>,
  selected: ReadonlySet<string>,
  now: number
): TaskListRow[] {
  const index = new Map<string, Worktree[]>()
  const placed = new Set<string>()
  const trackerKeys = new Set<string>()
  const rows: TaskListRow[] = []
  const seen = new Set<string>()

  function append(
    key: string,
    tracker: TaskTracker | null,
    source: string,
    matches: Worktree[]
  ): void {
    if (seen.has(key)) {
      return
    }
    seen.add(key)
    const workspaces = matches
      .filter((w) => !w.isArchived)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    for (const workspace of workspaces) {
      placed.add(workspace.id)
    }
    const archived = matches.length > 0 && !workspaces.length && !!tracker?.closed
    const rowAgents: TaskListRowAgent[] = workspaces.flatMap((w) =>
      (agents.get(w.id) ?? []).map((agent) => ({ ...agent, workspaceId: w.id }))
    )
    const cards = rowAgents
    const claim = aggregateClaims(cards)
    const running = rowAgents.filter((agent) => agent.dotState === 'working')
    const activeMs = running.length
      ? Math.max(
          ...running.map((agent) =>
            agent.startedAt && agent.startedAt > 0 ? Math.max(0, now - agent.startedAt) : 0
          )
        )
      : null
    const lastActiveAt = Math.max(
      ...workspaces.map((w) => w.lastActivityAt),
      ...rowAgents.map((agent) =>
        agent.dotState === 'working'
          ? now
          : (agent.finishedAt ?? agent.stateChangedAt ?? agent.startedAt ?? 0)
      ),
      0
    )
    const linked = tracker !== null || matches.some((w) => linkKeys(w).size > 0)
    const primary = workspaces[0]
    rows.push({
      key,
      tracker,
      linked,
      source,
      workspaces,
      archived,
      title: tracker?.title ?? (primary?.displayName || primary?.branch || primary?.path || ''),
      group: claim?.kind ?? (tracker?.closed ? 'delivered' : 'working'),
      dot: claim?.dotState ?? (tracker?.closed ? 'done' : 'idle'),
      agentCount: cards.length,
      runningCount: running.length,
      agents: rowAgents,
      activeMs: activeMs !== null && activeMs > 0 ? activeMs : null,
      lastActiveAt: lastActiveAt > 0 ? lastActiveAt : null,
      projectName: (primary && repos.get(primary.repoId)?.displayName) || null,
      branch: primary?.branch || null,
      isMainWorktree: primary?.isMainWorktree ?? false,
      summary:
        (tracker
          ? null
          : (rowAgents.find((agent) => agent.dotState === 'working' && agent.task?.trim())
              ?.task ??
            rowAgents.find((agent) => agent.task?.trim())?.task ??
            primary?.comment.trim() ??
            null)) || null
    })
  }

  for (const w of worktrees) {
    const folder = projectGroupIdFromRepoId(w.repoId) !== null
    if (!folder && !selected.has(w.repoId)) {
      continue
    }
    const keys = linkKeys(w)
    if (!keys.size && !w.isArchived) {
      append(JSON.stringify(['local', w.hostId, w.repoId, w.id]), null, 'local', [w])
    }
    for (const key of keys) {
      const bucket = index.get(key) ?? []
      bucket.push(w)
      index.set(key, bucket)
    }
  }
  for (const item of trackers) {
    const context = item.context
    const repoId = 'repoId' in item ? item.repoId : context?.repoId
    const external = trackerKey(item)
    trackerKeys.add(external)
    // Why: account-backed trackers (Linear/Jira) name no repo, and one issue
    // may be worked in several repos. Grouping by repo there would emit one
    // duplicate row per repo instead of the one task the issue is.
    const accountBacked = item.provider === 'linear' || item.provider === 'jira'
    const scope =
      item.provider === 'jira'
        ? item.siteId
        : item.provider === 'linear'
          ? (item.workspaceId ?? item.url)
          : context?.providerIdentity
    const source =
      'number' in item
        ? `${item.provider === 'github' ? 'GitHub' : 'GitLab'} ${item.type === 'mr' ? '!' : '#'}${item.number}`
        : `${item.provider === 'linear' ? 'Linear' : 'Jira'} ${item.identifier}`
    const groups = new Map<string, Worktree[]>()
    for (const w of index.get(external) ?? []) {
      const host = getWorktreeExecutionHostId(w, repos.get(w.repoId))
      const boundRepo = projectGroupIdFromRepoId(w.repoId)
        ? (w.linkedTaskSourceContext?.repoId ?? w.linkedWorkItem?.repoId ?? w.repoId)
        : w.repoId
      if (
        !context ||
        host !== context.hostId ||
        (repoId && repoId !== boundRepo) ||
        !matchesScope(item, w)
      ) {
        continue
      }
      const group = groups.get(accountBacked ? '' : boundRepo) ?? []
      group.push(w)
      groups.set(accountBacked ? '' : boundRepo, group)
    }
    // Account-backed trackers need not specify a repo. Never pool two repos by ticket number.
    if (!groups.size) {
      groups.set(repoId ?? '', [])
    }
    for (const [repo, matches] of groups) {
      append(JSON.stringify([external, context?.hostId, scope, repo]), item, source, matches)
    }
  }
  // Why: the tracker list is the page's filtered slice (GitHub is also
  // `is:open` by default), so a linked workspace whose tracker is on another
  // page, filtered out, or closed would otherwise be dropped even though it is
  // a non-archived task. Anchor those rows on the workspace link instead.
  for (const [external, linked] of index) {
    if (trackerKeys.has(external)) {
      continue
    }
    const groups = new Map<string, Worktree[]>()
    for (const w of linked) {
      if (w.isArchived || placed.has(w.id)) {
        continue
      }
      const boundRepo = projectGroupIdFromRepoId(w.repoId)
        ? (w.linkedTaskSourceContext?.repoId ?? w.linkedWorkItem?.repoId ?? w.repoId)
        : w.repoId
      const group = groups.get(boundRepo) ?? []
      group.push(w)
      groups.set(boundRepo, group)
    }
    for (const [repo, matches] of groups) {
      append(
        JSON.stringify([external, matches[0].hostId, 'linked', repo]),
        null,
        taskListSourceFromKey(external),
        matches
      )
    }
  }
  return rows
}
