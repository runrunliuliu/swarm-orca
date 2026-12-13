import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import { paneKeyPtyId, ptyPaneKey } from '../ipc/pty/pane/key-state'
import type { ActiveAgentTerminal } from './pool-terminal-attribution'

// Resolves "which agent is this PTY running" from spawn-time pane evidence:
// ptyId → paneKey (rememberPaneKeyForPty at spawn) → the hook server's status
// rows for that pane. The reverse map check rejects a stale forward entry left
// behind when a paneKey was re-registered to a different PTY. Terminal text is
// never consulted, so a lookalike banner in an unrelated PTY stays unattributed.

export type PaneStatusRowsReader = (paneKey: string) => readonly AgentStatusIpcPayload[]

export function createPtyAgentTerminalResolver(
  getPaneStatusRows: PaneStatusRowsReader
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
    if (best === null || best.agentType === undefined) {
      return null
    }
    return {
      agent: best.agentType,
      profile: best.model ?? null,
      providerSessionId: best.providerSession?.id ?? null,
      connectionId: best.connectionId ?? null,
      ...(best.restoredUnconfirmed === true ? { restoredUnconfirmed: true } : {})
    }
  }
}
