import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import { paneKeyPtyId, ptyPaneKey, rememberPaneKeyForPty } from '../ipc/pty/pane/key-state'
import { createPtyAgentTerminalResolver } from './pty-agent-evidence'

const LEAF_A = '0f3d2c1a-9b8e-4a7d-8c6f-5e4d3c2b1a09'
const LEAF_B = '1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d'
const PANE_A = `tab-a:${LEAF_A}`
const PANE_B = `tab-b:${LEAF_B}`

function row(overrides: Partial<AgentStatusIpcPayload>): AgentStatusIpcPayload {
  return {
    paneKey: PANE_A,
    connectionId: null,
    state: 'working',
    prompt: '',
    receivedAt: 1_000,
    stateStartedAt: 1_000,
    ...overrides
  }
}

afterEach(() => {
  for (const ptyId of ['pty-1', 'pty-2']) {
    const paneKey = ptyPaneKey.get(ptyId)
    if (paneKey) {
      ptyPaneKey.delete(ptyId)
      if (paneKeyPtyId.get(paneKey) === ptyId) {
        paneKeyPtyId.delete(paneKey)
      }
    }
  }
})

describe('createPtyAgentTerminalResolver', () => {
  it('resolves the newest agent row for a registered PTY', () => {
    rememberPaneKeyForPty('pty-1', PANE_A)
    const resolve = createPtyAgentTerminalResolver(() => [
      row({
        agentType: 'devin',
        receivedAt: 1_000,
        providerSession: { key: 'session_id', id: 'sess-old' }
      }),
      row({
        agentType: 'devin',
        receivedAt: 2_000,
        model: 'swe-2-flash',
        providerSession: { key: 'session_id', id: 'sess-new' },
        connectionId: 'conn-1',
        restoredUnconfirmed: true
      })
    ])

    expect(resolve('pty-1')).toEqual({
      agent: 'devin',
      profile: 'swe-2-flash',
      providerSessionId: 'sess-new',
      connectionId: 'conn-1',
      restoredUnconfirmed: true
    })
  })

  it('refuses a stale forward entry when the pane key moved to another PTY', () => {
    rememberPaneKeyForPty('pty-1', PANE_A)
    // Re-registering PANE_A to pty-2 drops pty-1's reverse entry.
    rememberPaneKeyForPty('pty-2', PANE_A)
    const resolve = createPtyAgentTerminalResolver(() => [
      row({ agentType: 'devin', providerSession: { key: 'session_id', id: 'sess-1' } })
    ])

    expect(resolve('pty-1')).toBeNull()
    expect(resolve('pty-2')).not.toBeNull()
  })

  it('ignores rows with no agent type or resume-only placeholders', () => {
    rememberPaneKeyForPty('pty-1', PANE_B)
    const resolve = createPtyAgentTerminalResolver(() => [
      row({ receivedAt: 3_000 }),
      row({ agentType: 'devin', receivedAt: 2_000, providerSessionOnly: true })
    ])

    expect(resolve('pty-1')).toBeNull()
  })

  it('returns null for a PTY with no spawn-time pane evidence', () => {
    const resolve = createPtyAgentTerminalResolver(() => [
      row({ agentType: 'devin', providerSession: { key: 'session_id', id: 'sess-1' } })
    ])

    expect(resolve('pty-unregistered')).toBeNull()
  })

  it('falls back to live Devin PTY identity before the first prompt creates a hook row', () => {
    rememberPaneKeyForPty('pty-1', PANE_A)
    const resolve = createPtyAgentTerminalResolver(
      () => [],
      (ptyId) => (ptyId === 'pty-1' ? { agent: 'devin', connectionId: null } : null)
    )

    expect(resolve('pty-1')).toEqual({
      agent: 'devin',
      profile: null,
      providerSessionId: null,
      connectionId: null
    })
  })

  it('prefers a restoredUnconfirmed hook row over the pre-prompt live agent fallback', () => {
    rememberPaneKeyForPty('pty-1', PANE_A)
    const resolve = createPtyAgentTerminalResolver(
      () => [
        row({
          agentType: 'devin',
          receivedAt: 2_000,
          providerSession: { key: 'session_id', id: 'sess-old' },
          restoredUnconfirmed: true
        })
      ],
      () => ({ agent: 'devin', connectionId: null })
    )

    expect(resolve('pty-1')).toMatchObject({
      agent: 'devin',
      providerSessionId: 'sess-old',
      restoredUnconfirmed: true
    })
  })
})
