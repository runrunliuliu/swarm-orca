/**
 * Read-only retrospective archive answer (issue #123, README §7.14.3): the four states must stay
 * four, a digest is recomputed rather than trusted, and reading must not repair anything.
 */
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isRecord } from '../../shared/unknown-record'
import type { TaskWorkbenchRetrospectiveAnswer } from '../../shared/task-workbench-retrospective-types'
import {
  RETROSPECTIVE_ARCHIVE_ROOT_ENV,
  readRetrospectiveArchive,
  resolveRetrospectiveArchiveRoot
} from './retrospective-archive'

const ISSUE = 123
const STORED_WORKTREE = '00000000-0000-4000-8000-000000000000::/workspace/example'
const GENERATED_AT = '2026-12-01T05:00:00Z'

const scratch: string[] = []

afterEach(() => {
  for (const directory of scratch.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function digest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

type Fixture = {
  root: string
  directory: string
  reportBytes: Buffer
  lines: string[]
}

function block(bytes: Buffer, name: string): { name: string; sha256: string; bytes: number } {
  return { name, sha256: digest(bytes), bytes: bytes.length }
}

/** One attempt directory plus the index line `retrospective_index.record` would have appended. */
function writeReport(
  root: string,
  label = 'issue-123-first',
  options: {
    verdict?: 'complete' | 'partial'
    gaps?: string[]
    issue?: number
    factsIssue?: string
  } = {}
): Fixture {
  const directory = join(root, label)
  const verdict = options.verdict ?? 'partial'
  const gaps = options.gaps ?? ['one store missing', 'no trae transcript']
  const factsBytes = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      issue: options.factsIssue ?? 'acme/repo#123',
      worktree: '/workspace/example',
      completeness: { verdict, gaps }
    })
  )
  const reportBytes = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      issue: options.factsIssue ?? 'acme/repo#123',
      generated_at: GENERATED_AT,
      facts: { path: 'issue-facts.json', sha256: digest(factsBytes) },
      completeness: { verdict, gaps },
      summary_metrics: { sessions_count: 1, total_turns: 2 },
      token_usage_groups: [],
      findings: [
        {
          id: 'F-01',
          title: 'a cause',
          dimension: 'system_defect',
          category: 'code_defect',
          severity: 'low',
          root_cause: 'because',
          evidence_pointers: [],
          measured_waste: { turns: 1, wall_seconds: 0 },
          proposal: {
            target_path: 'swarm/AGENTS.md',
            change_summary: 'change it',
            verification_metric: 'bare `sync` calls: 0'
          }
        }
      ],
      not_applied: true
    })
  )
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'issue-facts.json'), factsBytes)
  writeFileSync(join(directory, 'report.json'), reportBytes)
  const line = {
    schema_version: 1,
    kind: 'retrospective',
    issue: options.issue ?? ISSUE,
    worktree: STORED_WORKTREE,
    path: directory,
    attempt: label,
    generated_at: GENERATED_AT,
    recorded_at: '2026-12-01T05:01:00Z',
    report: block(reportBytes, 'report.json'),
    facts: block(factsBytes, 'issue-facts.json'),
    completeness: verdict,
    findings: { count: 1, by_severity: { low: 1 } }
  }
  return { root, directory, reportBytes, lines: [JSON.stringify(line)] }
}

function newRoot(): string {
  const parent = mkdtempSync(join(tmpdir(), 'orca-retrospective-'))
  scratch.push(parent)
  return join(parent, 'archive-root')
}

function writeIndex(root: string, lines: string[], terminated = true): void {
  mkdirSync(root, { recursive: true })
  const body = lines.length === 0 ? '' : lines.join('\n') + (terminated ? '\n' : '')
  writeFileSync(join(root, 'retrospective-index.jsonl'), body)
}

function answer(
  root: string,
  query: { issue?: number; worktree?: string } = { issue: ISSUE }
): TaskWorkbenchRetrospectiveAnswer {
  return readRetrospectiveArchive(root, query)
}

describe('retrospective archive root', () => {
  it('reads the deployment variable and never guesses a path', () => {
    expect(resolveRetrospectiveArchiveRoot({})).toBeNull()
    expect(resolveRetrospectiveArchiveRoot({ [RETROSPECTIVE_ARCHIVE_ROOT_ENV]: '   ' })).toBeNull()
    expect(
      resolveRetrospectiveArchiveRoot({ [RETROSPECTIVE_ARCHIVE_ROOT_ENV]: ' /archive ' })
    ).toBe('/archive')
  })
})

describe('readRetrospectiveArchive', () => {
  it('answers archived with the verified gaps count, not the index claim', () => {
    const root = newRoot()
    const fixture = writeReport(root)
    // The line claims a different finding count; the verified document is what answers.
    const claimed = JSON.parse(String(fixture.lines[0]))
    if (!isRecord(claimed.findings)) {
      throw new Error('fixture line is not an object')
    }
    claimed.findings = { count: 99, by_severity: { critical: 99 } }
    writeIndex(root, [JSON.stringify(claimed)])

    const result = answer(root)

    expect(result.state).toBe('archived')
    expect(result.answer).toBe(`archived: 1 report(s) for issue 123`)
    expect(result.reports).toHaveLength(1)
    const row = result.reports[0]
    expect(row?.state).toBe('ok')
    expect(row?.completeness).toEqual({
      verdict: 'partial',
      gaps: ['one store missing', 'no trae transcript']
    })
    expect(row?.completeness?.gaps).toHaveLength(2)
    expect(row?.findings).toEqual({ count: 1, bySeverity: { low: 1 } })
    expect(row?.recordedFindings).toEqual({ count: 99, bySeverity: { critical: 99 } })
    expect(row?.document).toMatchObject({ issue: 'acme/repo#123', schema_version: 1 })
    expect(result.unverified).toHaveLength(0)
  })

  it('keeps a none declaration with its reason verbatim', () => {
    const root = newRoot()
    writeIndex(root, [
      JSON.stringify({
        schema_version: 1,
        kind: 'retrospective-none',
        issue: ISSUE,
        worktree: STORED_WORKTREE,
        recorded_at: '2026-12-01T05:01:00Z',
        reason: 'no sessions were readable for this issue'
      })
    ])

    const result = answer(root)

    expect(result.state).toBe('none')
    expect(result.answer).toBe('none (no sessions were readable for this issue)')
    expect(result.none).toEqual([
      {
        reason: 'no sessions were readable for this issue',
        recordedAt: '2026-12-01T05:01:00Z',
        line: 1
      }
    ])
    expect(result.reports).toHaveLength(0)
  })

  it('answers unknown when the index is missing or holds no row for the key', () => {
    const empty = newRoot()
    writeIndex(empty, [])
    expect(answer(empty).state).toBe('unknown')

    const missing = newRoot()
    expect(answer(missing).state).toBe('unknown')
    expect(answer(missing).answer).toContain('no retrospective report registered for issue 123')

    const other = newRoot()
    writeIndex(other, writeReport(other, 'issue-9-first', { issue: 9 }).lines)
    const result = answer(other)
    expect(result.state).toBe('unknown')
    expect(result.reports).toHaveLength(0)
  })

  it('reads unreadable, not an empty list, when a named file is gone', () => {
    const root = newRoot()
    const fixture = writeReport(root)
    unlinkSync(join(fixture.directory, 'report.json'))
    writeIndex(root, fixture.lines)

    const result = answer(root)

    expect(result.state).toBe('unverified')
    expect(result.answer).toBe('unverified (report_missing)')
    expect(result.unverified).toHaveLength(1)
    expect(result.unverified[0]).toMatchObject({
      state: 'unreadable',
      reasons: ['report_missing'],
      generatedAt: GENERATED_AT,
      recordedAt: '2026-12-01T05:01:00Z'
    })
    // The recorded identity survives; the verified projection does not.
    expect(result.unverified[0]?.document).toBeNull()
    expect(result.unverified[0]?.completeness).toBeNull()
    expect(result.unverified[0]?.findings).toBeNull()
  })

  it('recomputes the digest: changed bytes are a mismatch and publish no document', () => {
    const root = newRoot()
    const fixture = writeReport(root)
    writeFileSync(join(fixture.directory, 'report.json'), Buffer.from('{"tampered":true}\n'))
    writeIndex(root, fixture.lines)

    const row = answer(root).unverified[0]

    expect(row?.state).toBe('mismatch')
    expect(row?.reasons).toEqual(['report_sha256_mismatch'])
    // Neither the new bytes nor the recorded summary may stand in for the report.
    expect(row?.document).toBeNull()
    expect(row?.completeness).toBeNull()
    expect(row?.findings).toBeNull()
  })

  it('names a corrupt line by number and refuses to call anything archived', () => {
    const root = newRoot()
    const fixture = writeReport(root)
    writeIndex(root, ['{"schema_version": 1, "kind": ', ...fixture.lines])

    const result = answer(root)

    expect(result.state).toBe('unverified')
    expect(result.skipped).toEqual([{ line: 1, reason: 'unparsable' }])
    expect(result.answer).toBe('unverified (skipped index line(s) 1 (unparsable))')
    // The good row is still listed as readable, but no key may claim `archived` while a line is lost.
    expect(result.reports).toHaveLength(1)
  })

  it('calls out a foreign row and a torn tail by their line numbers', () => {
    const root = newRoot()
    writeIndex(
      root,
      [
        JSON.stringify({ schema_version: 1, kind: 'archive', issue: ISSUE }),
        JSON.stringify({ a: 1 })
      ],
      false
    )

    const result = answer(root)

    expect(result.skipped).toEqual([
      { line: 1, reason: 'not_a_retrospective_row' },
      { line: 2, reason: 'not_a_retrospective_row' }
    ])
    expect(result.tailIncomplete).toBe(true)
    expect(result.answer).toContain('skipped index line(s) 1 (not_a_retrospective_row)')
    expect(result.answer).toContain('index tail incomplete')
  })

  it('does not read or attest a row that points outside the archive root', () => {
    const root = newRoot()
    const fixture = writeReport(root)
    const outsideParent = mkdtempSync(join(tmpdir(), 'orca-outside-'))
    scratch.push(outsideParent)
    const outside = writeReport(outsideParent)
    const line = JSON.parse(String(fixture.lines[0]))
    line.path = outside.directory
    writeIndex(root, [JSON.stringify(line)])

    const row = answer(root).unverified[0]

    expect(row?.state).toBe('unreadable')
    expect(row?.reasons).toEqual(['report_path_outside_root', 'facts_path_outside_root'])
  })

  it('matches a stored <repoId>::<path> selector by its bare path', () => {
    const root = newRoot()
    writeIndex(root, writeReport(root).lines)

    expect(answer(root, { worktree: '/workspace/example' }).state).toBe('archived')
    expect(answer(root, { worktree: STORED_WORKTREE }).state).toBe('archived')
    expect(answer(root, { worktree: '/workspace/other' }).state).toBe('unknown')
  })

  it('reports an unreadable index as unverified instead of unknown', () => {
    const emptyRoot = newRoot()
    writeIndex(emptyRoot, [])
    // An empty file is `unknown` (parity), not an error.
    expect(answer(emptyRoot).state).toBe('unknown')

    // The same path as a directory cannot be read at all: that is not "nobody declared anything".
    const unreadableRoot = newRoot()
    mkdirSync(join(unreadableRoot, 'retrospective-index.jsonl'), { recursive: true })

    expect(answer(unreadableRoot).state).toBe('unverified')
    expect(answer(unreadableRoot).answer).toBe('unverified (index_unreadable)')
  })

  it('writes nothing: index and report bytes are identical after a read', () => {
    const root = newRoot()
    const fixture = writeReport(root)
    writeIndex(root, fixture.lines)
    const indexPath = join(root, 'retrospective-index.jsonl')
    const reportPath = join(fixture.directory, 'report.json')
    const before = [readFileSync(indexPath), readFileSync(reportPath), statSync(indexPath).mtimeMs]
    // Give the following read a state that a repairer would want to fix.
    writeFileSync(
      join(fixture.directory, 'issue-facts.json'),
      Buffer.from('{"issue":"acme/repo#123"}')
    )

    expect(answer(root).state).toBe('unverified')

    expect(readFileSync(indexPath)).toEqual(before[0])
    expect(readFileSync(reportPath)).toEqual(before[1])
    expect(statSync(indexPath).mtimeMs).toBe(before[2])
    // The unverified row is left as it is: no rewritten digest, no restored facts file.
    expect(JSON.parse(readFileSync(indexPath, 'utf8'))).toEqual(
      JSON.parse(String(fixture.lines[0]))
    )
  })
})
