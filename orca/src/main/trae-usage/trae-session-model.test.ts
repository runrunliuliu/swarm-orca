import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readTraeSessionModel } from './trae-session-model'

function makeTempSessionsDir(): string {
  return mkdtempSync(join(tmpdir(), 'trae-session-model-'))
}

describe('readTraeSessionModel', () => {
  it('reads turn_context.payload.model from nested date rollout JSONL', () => {
    const root = makeTempSessionsDir()
    try {
      const dayDir = join(root, '2026', '12', '27')
      mkdirSync(dayDir, { recursive: true })
      const sessionId = '01a2b2be-accf-7d82-b559-d480f9a014fc'
      writeFileSync(
        join(dayDir, `rollout-2026-12-27T08-00-00-${sessionId}.jsonl`),
        [
          JSON.stringify({ type: 'session_meta', payload: { model_provider: 'trae' } }),
          JSON.stringify({
            type: 'turn_context',
            payload: { model: 'DeepSeek-V4.1-Flash', model_provider: 'trae' }
          })
        ].join('\n')
      )
      expect(readTraeSessionModel(sessionId, root)).toBe('DeepSeek-V4.1-Flash')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('falls back to collaboration_mode.settings.model when payload.model is absent', () => {
    const root = makeTempSessionsDir()
    try {
      const dayDir = join(root, '2026', '12', '27')
      mkdirSync(dayDir, { recursive: true })
      const sessionId = '01a2b16f-6caf-7573-9a38-21b1898a79ee'
      writeFileSync(
        join(dayDir, `rollout-2026-12-27T08-05-00-${sessionId}.jsonl`),
        JSON.stringify({
          type: 'turn_context',
          payload: { collaboration_mode: { settings: { model: 'Seed-2.2-Turbo' } } }
        })
      )
      expect(readTraeSessionModel(sessionId, root)).toBe('Seed-2.2-Turbo')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('returns null for missing, empty, or unsafe session ids and rollouts without model', () => {
    const root = makeTempSessionsDir()
    try {
      const dayDir = join(root, '2026', '12', '27')
      mkdirSync(dayDir, { recursive: true })
      writeFileSync(
        join(dayDir, 'rollout-2026-12-27T08-10-00-sess-no-model.jsonl'),
        JSON.stringify({ type: 'session_meta', payload: { model_provider: 'trae' } })
      )
      expect(readTraeSessionModel('sess-no-model', root)).toBeNull()
      expect(readTraeSessionModel('missing', root)).toBeNull()
      expect(readTraeSessionModel('', root)).toBeNull()
      expect(readTraeSessionModel('../escape', root)).toBeNull()
      expect(readTraeSessionModel('a/b', root)).toBeNull()
      expect(readTraeSessionModel('sess with space', root)).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
