import { isAgentJournalTurnOutcome } from '../../../../shared/agent-turn-outcome'
import type { AgentStatusEntry } from '../../../../shared/agent-status-types'
import type { DashboardCard } from '../../../../shared/dashboard-snapshot'
import {
  activeMentoredPairMentorHandle,
  type MentoredPairRecord
} from '@/lib/mentor-pair-state'
import type { AgentTokenView } from '@/components/task-workbench/task-workbench-view'
import type { JoinAgentInput } from './task-workbench-selector-types'

/**
 * The per-row facts a projected card cannot carry, assembled for the join
 * (issue #389 moved this out of the view hook when the Mentor marking pushed
 * it over the file's line budget — the rules are unchanged).
 *
 * `outcome` goes through `isAgentJournalTurnOutcome` instead of a cast, so an
 * absent or unexpected verdict stays unknown and a plain Stop is never read as
 * success. `mentor` marks the row whose terminal handle is the worktree's
 * recorded read-only Mentor, so the deliver projection applies the reviewer
 * rules instead of the one-writer rule.
 */
export function buildTaskWorkbenchAgentInputs(args: {
  worktreeIds: readonly string[]
  cardsByWorktree: ReadonlyMap<string, readonly DashboardCard[]>
  agentStatusByPaneKey: Readonly<Record<string, AgentStatusEntry>>
  agentTokens: Readonly<Record<string, AgentTokenView>>
  archivedTokens: ReadonlyMap<string, AgentTokenView>
  mentoredPairs: ReadonlyMap<string, MentoredPairRecord>
}): Record<string, JoinAgentInput[]> {
  const agentsByWorktree: Record<string, JoinAgentInput[]> = {}
  for (const worktreeId of args.worktreeIds) {
    const mentorHandle = activeMentoredPairMentorHandle(args.mentoredPairs.get(worktreeId))
    agentsByWorktree[worktreeId] = (args.cardsByWorktree.get(worktreeId) ?? []).map((card) => {
      const entry = args.agentStatusByPaneKey[card.paneKey]
      const verdict = entry?.mainAgent?.outcome
      const tokens = args.agentTokens[card.paneKey] ?? args.archivedTokens.get(card.paneKey)
      return {
        card,
        ...(isAgentJournalTurnOutcome(verdict) ? { outcome: verdict } : {}),
        ...(entry?.sessionBoundary === true ? { sessionBoundary: true } : {}),
        ...(tokens ? { tokens } : {}),
        ...(mentorHandle != null && entry?.terminalHandle === mentorHandle
          ? { mentor: true }
          : {})
      }
    })
  }
  return agentsByWorktree
}
