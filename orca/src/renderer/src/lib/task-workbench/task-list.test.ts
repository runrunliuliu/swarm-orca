import { describe, expect, it } from 'vitest'
import type { TaskSourceContext } from '../../../../shared/task-source-context'
import type { Worktree } from '../../../../shared/worktree/types'
import { makeWorktree } from '@/store/slices/store-test-helpers'
import { projectTaskList, type TaskTracker } from './task-list'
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
  selected: string[] = [repoId, 'other']
) {
  return projectTaskList(
    items,
    worktrees,
    new Map(),
    new Map(Object.entries(agents)),
    new Set(selected),
    100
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
})
