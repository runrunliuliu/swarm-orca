import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readCompletedIssueEvents } from './completed-issues-index'

function rootWithIndex(lines: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-delivery-index-'))
  writeFileSync(join(root, 'index.jsonl'), `${lines.join('\n')}\n`)
  return root
}

const ARCHIVE_ROW = {
  schema_version: 1,
  kind: 'archive',
  issue: 42,
  trial: null,
  created_at: '2026-12-20T10:00:00+00:00'
}

describe('readCompletedIssueEvents', () => {
  it('reports a missing index as missing, not as an empty history', () => {
    const root = mkdtempSync(join(tmpdir(), 'orca-delivery-index-'))
    expect(readCompletedIssueEvents(root)).toEqual({ status: 'missing' })
  })

  it('keeps archive and none rows with an issue, drops trials and non-decision rows', () => {
    const root = rootWithIndex([
      JSON.stringify(ARCHIVE_ROW),
      JSON.stringify({
        ...ARCHIVE_ROW,
        kind: 'none',
        issue: 43,
        created_at: '2026-12-21T01:00:00+00:00'
      }),
      JSON.stringify({ ...ARCHIVE_ROW, kind: 'archive', issue: null, trial: 't-1' }),
      JSON.stringify({ ...ARCHIVE_ROW, kind: 'retrospective' }),
      'not json at all'
    ])
    const read = readCompletedIssueEvents(root)
    expect(read.status).toBe('ok')
    if (read.status !== 'ok') {
      return
    }
    expect(read.events).toEqual([
      { issue: 42, completedAt: '2026-12-20T10:00:00+00:00' },
      { issue: 43, completedAt: '2026-12-21T01:00:00+00:00' }
    ])
    expect(read.skipped).toBe(1)
    expect(read.tailIncomplete).toBe(false)
  })

  it('flags a torn final line without dropping the complete rows before it', () => {
    const root = mkdtempSync(join(tmpdir(), 'orca-delivery-index-'))
    writeFileSync(join(root, 'index.jsonl'), `${JSON.stringify(ARCHIVE_ROW)}\n{"kind":"arch`)
    const read = readCompletedIssueEvents(root)
    expect(read.status).toBe('ok')
    if (read.status !== 'ok') {
      return
    }
    expect(read.events).toHaveLength(1)
    expect(read.tailIncomplete).toBe(true)
  })
})
