import { describe, expect, it } from 'vitest'
import type { TaskSourceContext } from '../../../../shared/task-source-context'
import type { Repo } from '../../../../shared/repo-types'
import type { Worktree } from '../../../../shared/worktree/types'
import { makeWorktree } from '@/store/slices/store-test-helpers'
import { projectTaskList, type TaskTracker } from './task-list'
import {
  taskListFilterCounts,
  taskListVisibleRows
} from './task-list-filters'
import type { TaskWorkbenchRowAgent } from './task-workbench-row-activity'

const repoId = 'repo'
const context: TaskSourceContext = {
  kind: 'task-source',
  provider: 'github',
  hostId: 'local',
  projectId: 'project',
  repoId
}

const issue: TaskTracker = {
  provider: 'github',
  type: 'issue',
  number: 42,
  repoId,
  context,
  title: 'Example',
  closed: false,
  open: () => {},
  create: () => {}
}
const gitlabContext: TaskSourceContext = { ...context, provider: 'gitlab' }
// Why no repoId: the real account-backed Linear context is built without one
// (`use-task-page-source-availability.ts`), which is what lets one issue span repos.
const linearContext: TaskSourceContext = {
  kind: 'task-source',
  provider: 'linear',
  projectId: 'account-backed-task-source',
  hostId: 'local'
}
const jiraContext: TaskSourceContext = {
  ...context,
  provider: 'jira',
  providerIdentity: { provider: 'jira', siteId: 'site' }
}

const cases: [TaskTracker, Partial<Worktree>, string[]][] = [
  [issue, { linkedIssue: 42 }, ['second', 'first']],
  [
    {
      provider: 'gitlab',
      type: 'mr',
      number: 42,
      repoId,
      context: gitlabContext,
      title: 'Example',
      closed: false,
      open: () => {},
      create: () => {}
    },
    { linkedGitLabMR: 42 },
    ['second', 'first']
  ],
  [
    {
      provider: 'linear',
      identifier: 'APP-42',
      url: '',
      workspaceId: 'org',
      context: linearContext,
      title: 'Example',
      closed: false,
      open: () => {},
      create: () => {}
    },
    { linkedLinearIssue: 'app-42', linkedLinearIssueWorkspaceId: 'org' },
    // Why three: an account-backed issue with no repo is the same task in every
    // selected repo, so the workspace in `other` belongs to the same row.
    ['second', 'first', 'other']
  ],
  [
    {
      provider: 'jira',
      identifier: 'APP-42',
      siteId: 'site',
      context: jiraContext,
      title: 'Example',
      closed: false,
      open: () => {},
      create: () => {}
    },
    {
      linkedTaskSourceContext: jiraContext,
      linkedWorkItem: {
        provider: 'jira',
        type: 'issue',
        number: 0,
        title: 'Example',
        url: '',
        jiraIdentifier: 'APP-42'
      }
    },
    ['second', 'first']
  ]
]

function project(
  items: TaskTracker[],
  worktrees: Worktree[],
  agents: Record<string, TaskWorkbenchRowAgent[]> = {},
  selected: string[] = [repoId, 'other'],
  repos: ReadonlyMap<string, Repo> = new Map(),
  now = 100
) {
  return projectTaskList(
    items,
    worktrees,
    repos,
    new Map(Object.entries(agents)),
    new Set(selected),
    now
  )
}

describe('task list', () => {
  it.each(cases)('collects every $provider workspace within the source scope', (item, links, ids) => {
    const workspaces = [
      makeWorktree({ id: 'first', repoId, ...links }),
      makeWorktree({ id: 'second', repoId, ...links, lastActivityAt: 10 }),
      makeWorktree({ id: 'other', repoId: 'other', ...links }),
      makeWorktree({ id: 'remote', repoId, ...links, hostId: 'ssh:elsewhere' })
    ]
    const rows = project([item, item], workspaces)
    expect(rows).toHaveLength(1)
    expect(rows[0].workspaces.map((w) => w.id)).toEqual(ids)
    expect(rows[0].linked).toBe(true)
  })

  it('groups independently of most recent workspace, archived agents and tracker presence', () => {
    const trees = ['done', 'active', 'archived', 'local'].map((id) =>
      makeWorktree({
        id,
        repoId,
        linkedIssue: id === 'local' ? null : 42,
        isArchived: id === 'archived'
      })
    )
    const agents: Record<string, TaskWorkbenchRowAgent[]> = {
      done: [{ dotState: 'done' }],
      active: [{ dotState: 'working' }],
      archived: [{ dotState: 'blocked' }],
      local: [{ dotState: 'working' }]
    }
    const rows = project([issue], trees, agents)
    expect(rows.map((r) => r.group)).toEqual(['working', 'working'])
    expect(rows.find((r) => r.tracker)?.agentCount).toBe(2)
    agents.active = [{ dotState: 'waiting' }]
    expect(project([issue], trees, agents).find((r) => r.tracker)?.group).toBe('needs-you')
    agents.active = [{ dotState: 'done', sessionBoundary: true }]
    expect(project([issue], trees, agents).find((r) => r.tracker)?.group).toBe('delivered')
  })

  it('uses tracker evidence without inventing an active binding or an orphan task', () => {
    const closed = { ...issue, closed: true }
    expect(project([issue], [])[0].group).toBe('working')
    expect(project([closed], [])[0]).toMatchObject({ group: 'delivered', archived: false })
    const old = makeWorktree({ id: 'old', repoId, linkedIssue: 42, isArchived: true })
    expect(project([closed], [old])[0]).toMatchObject({ archived: true, workspaces: [] })
    expect(project([], [old])).toEqual([])
    expect(
      project([{ ...issue, context: null }], [{ ...old, isArchived: false }])[0].workspaces
    ).toEqual([])
  })

  it('keeps a linked workspace whose tracker is not on the page', () => {
    const rows = project(
      [],
      [
        makeWorktree({ id: 'closed-issue', repoId, linkedIssue: 42, displayName: 'Ship it' }),
        makeWorktree({ id: 'bitbucket', repoId, linkedBitbucketPR: 7, displayName: 'Ship it too' })
      ],
      { 'closed-issue': [{ dotState: 'done' }] }
    )
    expect(rows.map((r) => [r.source, r.tracker, r.linked, r.group])).toEqual([
      ['GitHub #42', null, true, 'delivered'],
      ['Bitbucket PR #7', null, true, 'working']
    ])
  })

  it('lists one row for an account-backed issue worked in two repos', () => {
    const linear: TaskTracker = {
      provider: 'linear',
      identifier: 'APP-42',
      url: '',
      workspaceId: 'org',
      context: linearContext,
      title: 'Example',
      closed: false,
      open: () => {},
      create: () => {}
    }
    const rows = project(
      [linear],
      [
        makeWorktree({
          id: 'repo-a',
          repoId,
          linkedLinearIssue: 'app-42',
          linkedLinearIssueWorkspaceId: 'org'
        }),
        makeWorktree({
          id: 'repo-b',
          repoId: 'repo-b',
          linkedLinearIssue: 'app-42',
          linkedLinearIssueWorkspaceId: 'org'
        })
      ],
      {},
      [repoId, 'repo-b']
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].workspaces.map((w) => w.id).sort()).toEqual(['repo-a', 'repo-b'])
  })

  it('marks only a workspace with no provider link as no tracker', () => {
    const [row] = project([], [makeWorktree({ id: 'local', repoId })])
    expect(row).toMatchObject({ tracker: null, linked: false, source: 'local' })
  })

  it('projects local-row context: project, branch, summary and per-agent detail', () => {
    const repo: Repo = {
      id: repoId,
      path: '/tmp/repo',
      displayName: 'acme/web-app',
      badgeColor: '#fff',
      addedAt: 1
    }
    const worktree = makeWorktree({
      id: 'local',
      repoId,
      branch: 'feat/task-page',
      comment: 'Workspace note',
      lastActivityAt: 50
    })
    const agents: Record<string, TaskWorkbenchRowAgent[]> = {
      local: [
        {
          dotState: 'working',
          startedAt: 40,
          stateChangedAt: 90,
          task: 'Fix the flaky test',
          label: 'claude'
        },
        { dotState: 'done', finishedAt: 80, task: 'Older task' }
      ]
    }
    const [row] = project([], [worktree], agents, undefined, new Map([[repoId, repo]]))
    expect(row).toMatchObject({
      projectName: 'acme/web-app',
      branch: 'feat/task-page',
      // The running agent's reported task beats the workspace note.
      summary: 'Fix the flaky test',
      agentCount: 2,
      runningCount: 1,
      // Longest current turn, not a span across the finished one.
      activeMs: 60,
      // A running agent is active now; finished evidence stays in the past.
      lastActiveAt: 100
    })
    expect(row.agents.map((agent) => agent.workspaceId)).toEqual(['local', 'local'])
  })

  it('marks the main working tree so a tracker-less row can name it', () => {
    const main = makeWorktree({
      id: 'main',
      repoId,
      isMainWorktree: true,
      displayName: 'main',
      branch: 'main'
    })
    const linked = makeWorktree({
      id: 'linked',
      repoId,
      linkedIssue: 42,
      isMainWorktree: true,
      displayName: 'main',
      branch: 'main'
    })
    const rows = project([issue], [main, linked])
    const local = rows.find((row) => row.tracker === null)
    const tracker = rows.find((row) => row.tracker !== null)
    expect(local).toMatchObject({ isMainWorktree: true, branch: 'main' })
    expect(tracker?.isMainWorktree).toBe(true)
  })

  it('falls back to the workspace comment, then to nothing, for the summary', () => {
    const commented = makeWorktree({ id: 'a', repoId, comment: '  Tidy startup  ' })
    const bare = makeWorktree({ id: 'b', repoId })
    const rows = project([], [commented, bare])
    expect(rows.find((row) => row.workspaces[0].id === 'a')?.summary).toBe('Tidy startup')
    expect(rows.find((row) => row.workspaces[0].id === 'b')?.summary).toBeNull()
    // A non-working agent's task still beats the comment.
    const withDone = makeWorktree({ id: 'c', repoId, comment: 'Note' })
    const [row] = project([], [withDone], {
      c: [{ dotState: 'done', finishedAt: 10, task: 'Finished task' }]
    })
    expect(row.summary).toBe('Finished task')
    expect(row.lastActiveAt).toBe(10)
    expect(row.activeMs).toBeNull()
  })

  it('reports last activity as the newest evidence, never a cumulative span', () => {
    const worktree = makeWorktree({ id: 'local', repoId, lastActivityAt: 30 })
    const [row] = project([], [worktree], {
      local: [
        { dotState: 'done', startedAt: 10, finishedAt: 20 },
        { dotState: 'done', startedAt: 60, finishedAt: 90 }
      ]
    })
    // The old span would have been 80 (10 -> 90); the honest answer is 90.
    expect(row.lastActiveAt).toBe(90)
    expect(row.activeMs).toBeNull()
  })

  it('intersects status and no-tracker counts instead of reporting stale totals', () => {
    const trees = [
      makeWorktree({ id: 'linked-working', repoId, linkedIssue: 42 }),
      makeWorktree({ id: 'local-done', repoId }),
      makeWorktree({ id: 'local-working', repoId })
    ]
    const agents: Record<string, TaskWorkbenchRowAgent[]> = {
      'linked-working': [{ dotState: 'working' }],
      'local-done': [{ dotState: 'done', finishedAt: 10 }],
      'local-working': [{ dotState: 'working' }]
    }
    const rows = project([issue], trees, agents)
    // Local rows project before tracker rows.
    expect(rows.map((row) => [row.linked, row.group])).toEqual([
      [false, 'delivered'],
      [false, 'working'],
      [true, 'working']
    ])
    const none = { group: null, local: false, archived: false } as const
    expect(taskListFilterCounts(rows, none)).toEqual({
      groups: { 'needs-you': 0, working: 2, delivered: 1 },
      local: 2
    })
    // "No tracker" narrows every status count to the local scope.
    expect(taskListFilterCounts(rows, { ...none, local: true })).toEqual({
      groups: { 'needs-you': 0, working: 1, delivered: 1 },
      local: 2
    })
    // A status narrows the no-tracker count the same way; the status counts
    // themselves ignore their own dimension and still cover every group.
    expect(taskListFilterCounts(rows, { ...none, group: 'working' })).toEqual({
      groups: { 'needs-you': 0, working: 2, delivered: 1 },
      local: 1
    })
    expect(
      taskListFilterCounts(rows, { group: 'working', local: true, archived: false })
    ).toEqual({
      groups: { 'needs-you': 0, working: 1, delivered: 1 },
      local: 1
    })
    // The visible list is empty, but the counts still advertise the sibling
    // groups inside the no-tracker scope so the user can click out of the
    // dead end — only the no-tracker count itself intersects to zero.
    expect(
      taskListVisibleRows(rows, { group: 'needs-you', local: true, archived: false })
    ).toEqual([])
    expect(taskListFilterCounts(rows, { group: 'needs-you', local: true, archived: false })).toEqual(
      { groups: { 'needs-you': 0, working: 1, delivered: 1 }, local: 0 }
    )
  })

  it('keeps archived rows out of counts and the list until the archived view is on', () => {
    const closed = { ...issue, closed: true }
    const old = makeWorktree({ id: 'old', repoId, linkedIssue: 42, isArchived: true })
    const rows = project([closed], [old])
    expect(rows[0].archived).toBe(true)
    const hidden = { group: null, local: false, archived: false } as const
    expect(taskListVisibleRows(rows, hidden)).toEqual([])
    expect(taskListFilterCounts(rows, hidden).groups.delivered).toBe(0)
    expect(
      taskListFilterCounts(rows, { ...hidden, archived: true }).groups.delivered
    ).toBe(1)
  })
})
