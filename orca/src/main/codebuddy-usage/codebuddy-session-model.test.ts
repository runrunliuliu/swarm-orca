import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readCodebuddySessionModel } from './codebuddy-session-model'

let dir: string | null = null

function projectsDir(): string {
  dir = mkdtempSync(join(tmpdir(), 'cb-session-'))
  return dir
}

afterEach(() => {
  if (dir) {
    rmSync(dir, { recursive: true, force: true })
    dir = null
  }
})

function writeSession(root: string, bucket: string, sessionId: string, lines: unknown[]): void {
  const bucketDir = join(root, bucket)
  mkdirSync(bucketDir, { recursive: true })
  writeFileSync(
    join(bucketDir, `${sessionId}.jsonl`),
    lines.map((line) => JSON.stringify(line)).join('\n')
  )
}

describe('readCodebuddySessionModel', () => {
  it('reads providerData.model from the session transcript head', () => {
    const root = projectsDir()
    writeSession(root, 'bucket-a', 'sess-1', [
      { type: 'meta', cwd: '/repo' },
      { providerData: { model: 'deepseek-v4.1-flash', rawUsage: {} } },
      { providerData: { model: 'other-model' } }
    ])
    expect(readCodebuddySessionModel('sess-1', root)).toBe('deepseek-v4.1-flash')
  })

  it('falls back to requestModelId/requestModelName and ignores subagent logs', () => {
    const root = projectsDir()
    writeSession(root, 'bucket-a', 'sess-2', [{ providerData: { requestModelId: 'model-by-id' } }])
    // A subagent transcript under a session dir must not be picked up.
    const subDir = join(root, 'bucket-a', 'sess-2', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(
      join(subDir, 'agent-1.jsonl'),
      JSON.stringify({ providerData: { model: 'subagent-model' } })
    )
    expect(readCodebuddySessionModel('sess-2', root)).toBe('model-by-id')
  })

  it('returns null for missing sessions, empty ids and path-like ids', () => {
    const root = projectsDir()
    expect(readCodebuddySessionModel('missing', root)).toBeNull()
    expect(readCodebuddySessionModel('', root)).toBeNull()
    expect(readCodebuddySessionModel('../escape', root)).toBeNull()
    expect(readCodebuddySessionModel('a/b', root)).toBeNull()
  })

  it('returns null when no record carries a model', () => {
    const root = projectsDir()
    writeSession(root, 'bucket-a', 'sess-3', [{ type: 'meta' }, 'not json at all'])
    expect(readCodebuddySessionModel('sess-3', root)).toBeNull()
  })
})
