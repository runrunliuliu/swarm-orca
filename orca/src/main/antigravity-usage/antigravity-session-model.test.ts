import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readAntigravitySessionModel } from './antigravity-session-model'

let dir: string | null = null

function dataRoot(): string {
  dir = mkdtempSync(join(tmpdir(), 'agy-session-'))
  return dir
}

afterEach(() => {
  if (dir) {
    rmSync(dir, { recursive: true, force: true })
    dir = null
  }
})

function writeTranscript(root: string, conversationId: string, lines: unknown[]): void {
  const logsDir = join(root, 'brain', conversationId, '.system_generated', 'logs')
  mkdirSync(logsDir, { recursive: true })
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')
  )
}

describe('readAntigravitySessionModel', () => {
  it('reads the launch slug from the transcript head', () => {
    const root = dataRoot()
    writeTranscript(root, 'conv-1', [
      { step_index: 0, type: 'USER_INPUT', content: 'hi' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-medium',
        output_tokens: 12
      },
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'other-model' }
    ])
    expect(readAntigravitySessionModel('conv-1', root)).toBe('gemini-4-neon-medium')
  })

  it('returns null for missing transcripts, empty ids and path-like ids', () => {
    const root = dataRoot()
    expect(readAntigravitySessionModel('missing', root)).toBeNull()
    expect(readAntigravitySessionModel('', root)).toBeNull()
    expect(readAntigravitySessionModel('../escape', root)).toBeNull()
    expect(readAntigravitySessionModel('a/b', root)).toBeNull()
    expect(readAntigravitySessionModel('conv with space', root)).toBeNull()
  })

  it('returns null when no record carries a model', () => {
    const root = dataRoot()
    writeTranscript(root, 'conv-2', [
      { type: 'USER_INPUT', content: 'hi' },
      'not json at all',
      { type: 'GENERIC', content: '{}' }
    ])
    expect(readAntigravitySessionModel('conv-2', root)).toBeNull()
  })

  it('skips non-JSON and oversized lines before finding the model', () => {
    const root = dataRoot()
    writeTranscript(root, 'conv-3', [
      'garbage line',
      { type: 'USER_INPUT' },
      { type: 'PLANNER_RESPONSE', model: '  claude-opus-5-5-high  ' }
    ])
    expect(readAntigravitySessionModel('conv-3', root)).toBe('claude-opus-5-5-high')
  })
})
