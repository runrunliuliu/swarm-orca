import type { AgentStatusIpcPayload } from '../../shared/agent-status-types'
import type { RuntimeTerminalAgentTurnEvidence } from '../../shared/runtime-terminal-agent-turn-evidence-contract'

/**
 * Project one hook row into the turn-evidence wire shape. Whitelist only:
 * `launchToken`, `launchTokenHash`, `stateHistory`, `toolInput`,
 * `interactivePrompt`, `orchestration`, `subagents`, `children`, the
 * observation facet and prompt/model text stay host-side — the consumer binds
 * on identity fields only.
 */
export function projectAgentTurnEvidence(
  row: AgentStatusIpcPayload,
  handle: string
): RuntimeTerminalAgentTurnEvidence {
  return {
    handle,
    paneKey: row.paneKey,
    state: row.state,
    stateStartedAt: row.stateStartedAt,
    receivedAt: row.receivedAt,
    connectionId: row.connectionId ?? null,
    ...(row.terminalHandle !== undefined ? { terminalHandle: row.terminalHandle } : {}),
    ...(row.worktreeId !== undefined ? { worktreeId: row.worktreeId } : {}),
    ...(row.agentType !== undefined ? { agentType: row.agentType } : {}),
    ...(row.turnStartedAt !== undefined ? { turnStartedAt: row.turnStartedAt } : {}),
    ...(row.providerSession
      ? { providerSession: { key: row.providerSession.key, id: row.providerSession.id } }
      : {}),
    ...(row.executionId !== undefined ? { executionId: row.executionId } : {}),
    ...(row.interrupted !== undefined ? { interrupted: row.interrupted } : {}),
    ...(row.sessionBoundary !== undefined ? { sessionBoundary: row.sessionBoundary } : {}),
    ...(row.restoredUnconfirmed !== undefined
      ? { restoredUnconfirmed: row.restoredUnconfirmed }
      : {}),
    ...(row.providerSessionOnly !== undefined
      ? { providerSessionOnly: row.providerSessionOnly }
      : {})
  }
}
