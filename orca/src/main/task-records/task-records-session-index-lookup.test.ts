import { describe, expect, it } from 'vitest'
import type { AiVaultAgent, AiVaultSession } from '../../shared/ai-vault-types'
import { sessionRowFromIndexSession } from './task-records-session-index-lookup'

function session(agent: AiVaultAgent): AiVaultSession {
  return {
    id: `id-${agent}`,
    executionHostId: 'local',
    agent,
    sessionId: `session-${agent}`,
    title: 'a session',
    cwd: '/repo/feature',
    branch: null,
    model: null,
    filePath: `/logs/${agent}.jsonl`,
    codexHome: null,
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T11:00:00.000Z',
    modifiedAt: '2026-06-01T11:00:00.000Z',
    messageCount: 3,
    totalTokens: 100,
    previewMessages: [],
    queuedMessageCount: 0,
    subagentTranscriptCount: 0,
    resumeCommand: '',
    subagent: null
  }
}

function row(agent: AiVaultAgent) {
  return sessionRowFromIndexSession(session(agent), { source: 'backfill', recordedAt: 1_000 })
}

describe('index session attribution', () => {
  it('keeps the four older providers on their own bucket and claim key', () => {
    const older: AiVaultAgent[] = ['claude', 'codex', 'opencode', 'muse']
    for (const agent of older) {
      expect(row(agent)).toMatchObject({ provider: agent, key: 'session_id' })
    }
  })

  it('attributes pi and Antigravity sessions to their own providers', () => {
    expect(row('pi')).toMatchObject({ provider: 'pi', key: 'session_id' })
    expect(row('antigravity')).toMatchObject({ provider: 'antigravity', key: 'session_id' })
  })

  it('states an unknown provider for an agent outside the usage set', () => {
    const unknown = row('gemini')
    // No `provider` field at all (not `provider: undefined`) and the index's own field name,
    // because this build never observed the provider's field name for that agent.
    expect('provider' in unknown).toBe(false)
    expect(unknown.key).toBe('sessionId')
    expect(unknown.agentType).toBe('gemini')
  })
})
