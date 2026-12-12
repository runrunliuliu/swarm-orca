import { folderWorkspaceToWorktree } from '../../../src/shared/folder-workspace-worktree'
import type { FolderWorkspace } from '../../../src/shared/folder-workspace-types'
import type { Worktree } from '../../../src/shared/worktree/types'
import type { TaskWorkbenchRowAgent } from '../../../src/renderer/src/lib/task-workbench/task-workbench-row-activity'

/**
 * Data for the `task_list` rendered fixture (issue #284): six workspaces —
 * five bound to GitHub issues across the three row-activity claims plus one
 * local workspace with no tracker — and the per-agent facts the task rows now
 * read (task summary, label, state-change stamp). Clock values are relative to
 * module load so `Active …` / `Running …` render sane ages against the real
 * `now` the page uses; epoch literals would print absurd durations.
 */

const FIXTURE_NOW = Date.now()

function makeFixtureFolderWorkspace(id: string): FolderWorkspace {
  return {
    id,
    projectGroupId: 'project-group-drafts',
    name: 'Investigate slow startup',
    folderPath: `/tmp/task-drafts/${id}`,
    linkedTask: null,
    taskDraft: true,
    comment: '',
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 1,
    createdAt: 1,
    updatedAt: 1
  }
}

export function taskListFixtureWorkspaces(repoId: string): Worktree[] {
  return [412, 412, 413, 414, 415, null].map((number, index) => ({
    ...folderWorkspaceToWorktree(makeFixtureFolderWorkspace(String(index))),
    id: `workspace-${index}`,
    repoId,
    linkedIssue: number,
    lastActivityAt: FIXTURE_NOW - (index + 1) * 3_600_000,
    // The no-tracker row is the repo's main working tree on `main`: the row
    // must say "project · Main workspace" and keep the branch badge, not echo
    // "main" as its title (issue #284 acceptance).
    ...(index === 5 ? { isMainWorktree: true, displayName: 'main', branch: 'main' } : {})
  }))
}

export function taskListFixtureAgents(
  workspaces: readonly Worktree[]
): Map<string, TaskWorkbenchRowAgent[]> {
  return new Map(
    workspaces.map(({ id }, index) => [
      id,
      Array.from({ length: index === 3 ? 12 : 1 }, (_, agentIndex) => {
        // The 12-agent workspace mixes states so the row shows "12 · 6
        // running" — a uniform set would print the same digits twice.
        const dotState =
          index === 4
            ? 'waiting'
            : index === 1 || index === 2 || (index === 3 && agentIndex >= 6)
              ? 'done'
              : 'working'
        const done = dotState === 'done'
        return {
          dotState,
          startedAt: done
            ? FIXTURE_NOW - 3 * 3_600_000
            : FIXTURE_NOW - (5 + index) * 60_000,
          finishedAt: done ? FIXTURE_NOW - 2 * 3_600_000 : null,
          stateChangedAt: done
            ? FIXTURE_NOW - 2 * 3_600_000
            : FIXTURE_NOW - (index === 4 ? 8 : 5 + index) * 60_000,
          task:
            index === 5
              ? 'Reproduce the startup regression and profile the hot path'
              : `Task ${index}-${agentIndex} summary`,
          label: agentIndex % 2 === 0 ? 'claude' : 'codex'
        }
      })
    ])
  )
}
