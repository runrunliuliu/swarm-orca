/**
 * `taskWorkbench:retrospective` registration (issue #123): unset archive root is `disabled`, never
 * `unknown`, and a malformed request is answered instead of thrown.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  TASK_WORKBENCH_RETROSPECTIVE_CHANNEL,
  type TaskWorkbenchRetrospectiveAnswer
} from '../../shared/task-workbench-retrospective-types'
import {
  isRetrospectiveQuery,
  registerTaskWorkbenchRetrospectiveHandlers
} from './task-workbench-retrospective'

type Handler = (event: unknown, query: unknown) => TaskWorkbenchRetrospectiveAnswer

const handlers = new Map<string, Handler>()
const removed: string[] = []

vi.mock('electron', () => ({
  ipcMain: {
    removeHandler: (channel: string) => {
      removed.push(channel)
    },
    handle: (channel: string, handler: Handler) => {
      handlers.set(channel, handler)
    }
  }
}))

const scratch: string[] = []

afterEach(() => {
  for (const directory of scratch.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
  handlers.clear()
  removed.length = 0
})

function registered(): Handler {
  const handler = handlers.get(TASK_WORKBENCH_RETROSPECTIVE_CHANNEL)
  if (!handler) {
    throw new Error(`${TASK_WORKBENCH_RETROSPECTIVE_CHANNEL} was not registered`)
  }
  return handler
}

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** A minimal archive one issue can be found in; the reader's own states are covered elsewhere. */
function archiveWithOneReport(): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-retrospective-ipc-'))
  scratch.push(root)
  const directory = join(root, 'issue-123-first')
  mkdirSync(directory, { recursive: true })
  const facts = Buffer.from(JSON.stringify({ schema_version: 1, issue: 'acme/repo#123' }))
  const report = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      issue: 'acme/repo#123',
      generated_at: '2026-12-01T05:00:00Z',
      completeness: { verdict: 'complete', gaps: [] },
      findings: [],
      not_applied: true
    })
  )
  writeFileSync(join(directory, 'issue-facts.json'), facts)
  writeFileSync(join(directory, 'report.json'), report)
  const line = JSON.stringify({
    schema_version: 1,
    kind: 'retrospective',
    issue: 123,
    worktree: 'repo-1::/workspace/example',
    path: directory,
    attempt: 'issue-123-first',
    generated_at: '2026-12-01T05:00:00Z',
    recorded_at: '2026-12-01T05:01:00Z',
    report: { name: 'report.json', sha256: digest(report), bytes: report.length },
    facts: { name: 'issue-facts.json', sha256: digest(facts), bytes: facts.length },
    completeness: 'complete',
    findings: { count: 0, by_severity: {} }
  })
  writeFileSync(join(root, 'retrospective-index.jsonl'), `${line}\n`)
  return root
}

describe('taskWorkbench:retrospective', () => {
  it('answers 未启用 with a reason when no archive root is configured', () => {
    registerTaskWorkbenchRetrospectiveHandlers({ resolveArchiveRoot: () => null })

    expect(removed).toEqual([TASK_WORKBENCH_RETROSPECTIVE_CHANNEL])
    const answer = registered()(null, { issue: 123 })
    expect(answer.state).toBe('disabled')
    expect(answer.state).not.toBe('unknown')
    expect(answer.answer).toContain('ORCA_RETROSPECTIVE_ARCHIVE_ROOT')
    expect(answer.reports).toEqual([])
  })

  it('reads the configured archive for the queried issue', () => {
    const root = archiveWithOneReport()
    registerTaskWorkbenchRetrospectiveHandlers({ resolveArchiveRoot: () => root })

    const answer = registered()(null, { issue: 123 })

    expect(answer.state).toBe('archived')
    expect(answer.reports).toHaveLength(1)
    expect(answer.reports[0]?.line).toBe(1)
  })

  it.each([null, undefined, {}, { issue: 0 }, { issue: 1.5 }, { issue: '123' }, { worktree: ' ' }])(
    'answers invalid for a malformed query %# without reading the archive',
    (query) => {
      const resolveArchiveRoot = vi.fn(() => '/never-read')
      registerTaskWorkbenchRetrospectiveHandlers({ resolveArchiveRoot })

      const answer = registered()(null, query)

      expect(answer.state).toBe('invalid')
      expect(resolveArchiveRoot).not.toHaveBeenCalled()
    }
  )

  it('validates the query shape', () => {
    expect(isRetrospectiveQuery({ issue: 123 })).toBe(true)
    expect(isRetrospectiveQuery({ worktree: 'repo-1::/workspace/example' })).toBe(true)
    expect(isRetrospectiveQuery({ issue: 123, worktree: '/workspace/example' })).toBe(true)
    expect(isRetrospectiveQuery({})).toBe(false)
    expect(isRetrospectiveQuery({ issue: Number.NaN })).toBe(false)
    expect(isRetrospectiveQuery([])).toBe(false)
  })
})
