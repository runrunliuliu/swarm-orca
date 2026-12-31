import { describe, expect, it } from 'vitest'
import type { GitStatusResult } from '../../../../shared/git-status-types'
import {
  dirtyTreeFromStatus,
  taskWorkbenchDeliverDirtyTreeAttention
} from './task-workbench-deliver-dirty-tree'

// Issue #728: the panel's dirty-tree fact. The invariants that matter are the
// ones the notice and the commit tick stand on — distinct paths, the staged/
// unstaged dedupe, the untracked bucket, and the truncation flag that keeps a
// capped listing from posing as an exact count.
function status(entries: GitStatusResult['entries'], didHitLimit?: boolean): GitStatusResult {
  return {
    entries,
    conflictOperation: 'unknown',
    ...(didHitLimit === undefined ? {} : { didHitLimit })
  }
}

function entry(path: string, area: 'staged' | 'unstaged' | 'untracked') {
  return { path, status: 'modified' as const, area }
}

describe('dirtyTreeFromStatus', () => {
  it('returns undefined for a clean tree', () => {
    expect(dirtyTreeFromStatus('wt-1', status([]))).toBeUndefined()
  })

  it('counts a path staged and modified again once, not twice', () => {
    const tree = dirtyTreeFromStatus(
      'wt-1',
      status([entry('src/a.ts', 'staged'), entry('src/a.ts', 'unstaged')])
    )
    expect(tree).toEqual({ worktreeId: 'wt-1', modified: 1, untracked: 0, complete: true })
  })

  it('splits untracked paths into their own bucket', () => {
    const tree = dirtyTreeFromStatus(
      'wt-1',
      status([
        entry('src/a.ts', 'unstaged'),
        entry('notes.md', 'untracked'),
        entry('scratch/', 'untracked')
      ])
    )
    expect(tree).toMatchObject({ modified: 1, untracked: 2 })
  })

  it('marks a truncated listing incomplete so the notice cannot claim exact counts', () => {
    const tree = dirtyTreeFromStatus('wt-1', status([entry('a', 'unstaged')], true))
    expect(tree?.complete).toBe(false)
  })

  it('treats an absent didHitLimit as complete', () => {
    const tree = dirtyTreeFromStatus('wt-1', status([entry('a', 'unstaged')]))
    expect(tree?.complete).toBe(true)
  })
})

describe('taskWorkbenchDeliverDirtyTreeAttention', () => {
  it('states exact counts on a complete read', () => {
    const notice = taskWorkbenchDeliverDirtyTreeAttention({
      worktreeId: 'wt-1',
      modified: 3,
      untracked: 1,
      complete: true
    })
    expect(notice.key).toBe('auto.components.TaskWorkbenchDeliver.dirtyWorktree')
    expect(notice.values).toEqual({ value0: '3', value1: '1' })
  })

  it('warns the counts are a lower bound on a truncated read', () => {
    const notice = taskWorkbenchDeliverDirtyTreeAttention({
      worktreeId: 'wt-1',
      modified: 3,
      untracked: 1,
      complete: false
    })
    expect(notice.key).toBe('auto.components.TaskWorkbenchDeliver.dirtyWorktreePartial')
    expect(notice.fallback).toContain('may be higher')
  })
})
