import React, { useCallback, useRef } from 'react'
import { ChevronDown } from 'lucide-react'
import { AgentStateDot } from '@/components/AgentStateDot'
import type { DashboardAgentRow as DashboardAgentRowData } from '@/components/dashboard/useDashboardData'
import { AgentIcon } from '@/lib/agent-catalog'
import { agentTypeToIconAgent } from '@/lib/agent-status'
import { cn } from '@/lib/utils'
import { lastEnteredDoneAt } from '@/components/dashboard/agent-finished-timestamp'
import { formatShortTimeAgo } from '@/lib/short-time-ago'
import {
  buildSummaryAgentGroups,
  formatSummaryStateLabel,
  summarizeAgentIdentities,
  summarizeAgents,
  summaryGroupTitle,
  summaryStateDotState
} from './worktree-card-agent-summary'
import { translate } from '@/i18n/i18n'

export { CompactAgentRow } from './worktree-card-compact-agent-row'

function stopActivationKeyPropagation(e: React.KeyboardEvent): void {
  // Why: the surrounding worktree list handles Enter/Space as row activation.
  // Focused nested buttons need those keys to stay local.
  if (e.key === 'Enter' || e.key === ' ') {
    e.stopPropagation()
  }
}

type CompactAgentSummaryButtonProps = {
  agents: DashboardAgentRowData[]
  subjectLabel: string
  expanded: boolean
  onToggle: () => void
  // Why: single-session rows also show the session time under the compact spec;
  // callers pass it only for the compact card style.
  now?: number
}

function getSingleAgentSummaryTime(agent: DashboardAgentRowData, now: number): string | null {
  const doneAt = lastEnteredDoneAt(agent)
  if (doneAt !== null) {
    return formatShortTimeAgo(doneAt, now)
  }
  const startedAt = agent.startedAt > 0 ? agent.startedAt : agent.entry.stateStartedAt
  return startedAt > 0 ? formatShortTimeAgo(startedAt, now) : null
}

type CompactAgentExpansionProps = {
  expanded: boolean
  contentClassName?: string
  children: React.ReactNode
}

export function CompactAgentExpansion({
  expanded,
  contentClassName,
  children
}: CompactAgentExpansionProps): React.JSX.Element {
  const hasRenderedChildrenRef = useRef(expanded)
  if (expanded) {
    // Why: keep already-opened content mounted for the collapse transition
    // without paying an extra Effect-driven render on first expansion.
    hasRenderedChildrenRef.current = true
  }
  const shouldRenderChildren = expanded || hasRenderedChildrenRef.current

  return (
    <div
      className={cn(
        'compact-agent-expansion-grid',
        expanded && 'compact-agent-expansion-grid-expanded'
      )}
      aria-hidden={!expanded}
      inert={!expanded}
    >
      {/* Why: clip only the height animation; a gutter-hung chevron overflows horizontally. */}
      <div className="min-h-0 min-w-0 overflow-x-visible overflow-y-clip">
        {shouldRenderChildren && (
          <div
            className={cn(
              'compact-agent-expansion-content flex flex-col gap-0.5 pt-0.5',
              contentClassName
            )}
          >
            {children}
          </div>
        )}
      </div>
    </div>
  )
}

export function CompactAgentSummaryButton({
  agents,
  subjectLabel,
  expanded,
  onToggle,
  now
}: CompactAgentSummaryButtonProps): React.JSX.Element {
  const summary = summarizeAgents(agents, subjectLabel)
  const groups = buildSummaryAgentGroups(agents)
  // Why: groups are already priority-ordered (waiting first), so flattening
  // them puts the agents that need attention into the visible icon cluster.
  const priorityAgents = groups.flatMap((group) => group.agents)
  const visibleIconAgents = priorityAgents.slice(0, 3)
  const hiddenAgentCount = Math.max(0, agents.length - visibleIconAgents.length)
  const topGroup = groups[0] ?? null
  // Why: at 240px the "N agents: …" prefix truncates before "waiting"; lead
  // with the count that needs attention so icon+text survive narrow widths.
  const waitingLeadCount = topGroup?.state === 'waiting' ? topGroup.agents.length : 0
  const agentIdentitySummary = summarizeAgentIdentities(agents)
  const singleAgent = !expanded && agents.length === 1 && now !== undefined ? agents[0] : null
  const singleAgentTime = singleAgent ? getSingleAgentSummaryTime(singleAgent, now ?? 0) : null
  const stopPointerPropagation = useCallback((e: React.SyntheticEvent) => {
    e.stopPropagation()
  }, [])
  const handleToggle = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault()
      e.stopPropagation()
      onToggle()
    },
    [onToggle]
  )
  return (
    <button
      type="button"
      draggable={false}
      className={cn(
        'compact-agent-summary-button group/agent-summary flex h-6 w-full min-w-0 items-center gap-1 rounded-sm',
        'px-1 text-left text-xs leading-none text-muted-foreground',
        'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-worktree-sidebar-ring',
        // Why: worktree-sidebar-accent is near-white in light mode and dark in dark
        // mode, so hover lightening needs a theme-specific token mix.
        'hover:bg-worktree-sidebar-accent/55 dark:hover:bg-worktree-sidebar-foreground/[0.035]',
        // Why: expanded is a tree header inside the card, so only the
        // standalone collapsed pill gets a resting surface and border.
        expanded && 'compact-agent-summary-button-expanded'
      )}
      aria-label={
        expanded
          ? translate(
              'auto.components.sidebar.worktree.card.compact.agents.0c1debfe84',
              'Collapse {{value0}}',
              { value0: subjectLabel }
            )
          : translate(
              'auto.components.sidebar.worktree.card.compact.agents.289a1d2ca7',
              'Expand {{value0}}. {{value1}}',
              { value0: summary, value1: agentIdentitySummary }
            )
      }
      aria-expanded={expanded}
      onClick={handleToggle}
      onKeyDown={stopActivationKeyPropagation}
      onMouseDown={stopPointerPropagation}
      onPointerDown={stopPointerPropagation}
      onDragStart={stopPointerPropagation}
    >
      {expanded ? (
        <span className="min-w-0 flex-1 truncate px-1 font-medium text-muted-foreground">
          {subjectLabel}
        </span>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden" aria-hidden>
          {topGroup ? (
            <AgentStateDot
              state={summaryStateDotState(topGroup.state)}
              size="sm"
              title={summaryGroupTitle(topGroup.state)}
              // Why also the accessible name: the glyph's own state label describes a
              // stale report, so a group that never reported must not be announced as one.
              ariaLabel={summaryGroupTitle(topGroup.state)}
              tooltipSide="right"
            />
          ) : null}
          {/* Why: one flat icon cluster reads as "these agents", not per-state
                pills; priority order keeps waiting/failed identities visible. */}
          <span className="inline-flex shrink-0 items-center -space-x-0.5">
            {visibleIconAgents.map((agent) => (
              <span
                key={agent.paneKey}
                className="inline-flex size-4 items-center justify-center rounded-full border border-worktree-sidebar-border/70 bg-worktree-sidebar"
              >
                <AgentIcon agent={agentTypeToIconAgent(agent.agentType)} size={13} />
              </span>
            ))}
          </span>
          {hiddenAgentCount > 0 && (
            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground/70">
              +{hiddenAgentCount}
            </span>
          )}
          {waitingLeadCount > 0 && (
            <span className="shrink-0 font-medium text-status-warning">
              {`${waitingLeadCount} ${formatSummaryStateLabel('waiting')}`}
            </span>
          )}
          <span className="min-w-0 truncate">{summary}</span>
          {singleAgentTime ? (
            <span className="shrink-0 tabular-nums text-muted-foreground/70">
              {singleAgentTime}
            </span>
          ) : null}
        </span>
      )}
      <ChevronDown
        className={cn(
          'size-3 shrink-0 transition-transform duration-150',
          !expanded && '-rotate-90'
        )}
        aria-hidden
      />
    </button>
  )
}
