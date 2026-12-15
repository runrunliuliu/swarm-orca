import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import { paneKeyPtyId, ptyPaneKey } from '../ipc/pty/pane/key-state'
import type { ActiveAgentTerminal } from './pool-terminal-attribution'

// Resolves "which agent is this PTY running" from spawn-time pane evidence:
// ptyId → paneKey (rememberPaneKeyForPty at spawn) → the hook server's status
// rows for that pane. The reverse map check rejects a stale forward entry left
// behind when a paneKey was re-registered to a different PTY. Terminal text is
// never consulted, so a lookalike banner in an unrelated PTY stays unattributed.

export type PaneStatusRowsReader = (paneKey: string) => readonly AgentStatusIpcPayload[]

export type PtyLiveAgentReader = (
  ptyId: string
) => { agent: string; connectionId: string | null } | null

export function createPtyAgentTerminalResolver(
  getPaneStatusRows: PaneStatusRowsReader,
  getPtyLiveAgent?: PtyLiveAgentReader
): (ptyId: string) => ActiveAgentTerminal | null {
  return (ptyId) => {
    const paneKey = ptyPaneKey.get(ptyId)
    if (!paneKey || paneKeyPtyId.get(paneKey) !== ptyId) {
      return null
    }
    let best: AgentStatusIpcPayload | null = null
    for (const row of getPaneStatusRows(paneKey)) {
      if (!row.agentType || row.providerSessionOnly === true) {
        continue
      }
      if (best === null || row.receivedAt > best.receivedAt) {
        best = row
      }
    }
    if (best !== null && best.agentType !== undefined) {
      return {
        agent: best.agentType,
        profile: best.model ?? null,
        providerSessionId: best.providerSession?.id ?? null,
        connectionId: best.connectionId ?? null,
        ...(best.restoredUnconfirmed === true ? { restoredUnconfirmed: true } : {})
      }
    }
    // Pre-prompt fallback: a freshly launched Devin TUI has no hook status row
    // until the user's first prompt (SessionStart is intentionally not a status
    // row), yet the user may run `/usage` immediately. Only consulted when no
    // hook row exists for the pane (so a `restoredUnconfirmed` or non-Devin
    // hook row still takes precedence).
    const live = getPtyLiveAgent?.(ptyId) ?? null
    if (!live || live.agent !== 'devin') {
      return null
    }
    return {
      agent: live.agent,
      profile: null,
      providerSessionId: null,
      connectionId: live.connectionId
    }
  }
}
