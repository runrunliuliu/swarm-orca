import type { AgentStatusIpcPayload } from './agent-status-ipc-payload'

// Latest hook-server status row for read-only turn-end evidence: no freshness
// gate, whitelist projection only — secrets and prompt/facet text stay host-side.
export type RuntimeTerminalAgentTurnEvidence = Pick<
  AgentStatusIpcPayload,
  | 'paneKey'
  | 'terminalHandle'
  | 'worktreeId'
  | 'agentType'
  | 'state'
  | 'stateStartedAt'
  | 'turnStartedAt'
  | 'receivedAt'
  | 'providerSession'
  | 'executionId'
  | 'interrupted'
  | 'sessionBoundary'
  | 'restoredUnconfirmed'
  | 'providerSessionOnly'
  | 'connectionId'
> & { handle: string }
