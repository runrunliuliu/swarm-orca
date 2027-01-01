import React, { useCallback, useMemo, useRef, useState } from 'react'
import { Plus, Settings as SettingsIcon } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { AgentIcon, getAgentCatalog } from '@/lib/agent-catalog'
import { useAppStore } from '@/store'
import { useDetectedAgents, type AgentDetectionTarget } from '@/hooks/useDetectedAgents'
import { useQuotaRoutingRecommendation } from '@/hooks/useQuotaRoutingRecommendation'
import { getLocalAgentPreflightContext } from '@/lib/local-preflight-context'
import { localPreflightContextKey } from '@/lib/local-preflight-context-key'
import { resolveTabAgentRowRecommendation } from '@/components/tab-bar/tab-agent-launch-recommendation'
import {
  AgentRowPoolWarning,
  AgentRowRecommendedBadge,
  AgentRowRecommendedSummary,
  agentRowQuotaTooltip
} from '@/components/agent/agent-row-quota-annotations'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import {
  DEFAULT_DISABLED_TUI_AGENTS,
  filterEnabledTuiAgents
} from '../../../../shared/tui-agent-selection'
import { selectBotMenuQuotaRecommendations } from './bot-launch-target'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'

function orderAgents(
  defaultAgent: TuiAgent | 'blank' | null | undefined,
  detected: TuiAgent[]
): TuiAgent[] {
  const inCatalogOrder = getAgentCatalog()
    .filter((entry) => detected.includes(entry.id))
    .map((entry) => entry.id)
  if (!defaultAgent || defaultAgent === 'blank' || !inCatalogOrder.includes(defaultAgent)) {
    return inCatalogOrder
  }
  return [defaultAgent, ...inCatalogOrder.filter((id) => id !== defaultAgent)]
}

export function BotAgentMenuItems({
  onLaunchAgent,
  actionTitle,
  showSettings = true
}: {
  onLaunchAgent: (agent: TuiAgent) => void
  /** Tooltip/aria text per agent row; defaults to the new-session launch copy. */
  actionTitle?: (agent: TuiAgent, label: string) => string
  showSettings?: boolean
}): React.JSX.Element {
  // BOT owns local host authority: detection and quota routing both target the
  // same 'host' preflight bucket bot-tab-actions uses for launches.
  const agentDetectionTarget = useMemo<AgentDetectionTarget>(() => {
    const preflight = getLocalAgentPreflightContext(
      useAppStore.getState(),
      undefined,
      undefined,
      BOT_WORKTREE_ID
    )
    return {
      kind: 'local',
      worktreeId: BOT_WORKTREE_ID,
      contextKey: localPreflightContextKey(preflight)
    }
  }, [])
  const { detectedIds } = useDetectedAgents(agentDetectionTarget)
  const disabledAgents = useAppStore(
    (s) => s.settings?.disabledTuiAgents ?? DEFAULT_DISABLED_TUI_AGENTS
  )
  const defaultAgent = useAppStore((s) => s.settings?.defaultTuiAgent)
  const openSettingsPage = useAppStore((s) => s.openSettingsPage)
  const openSettingsTarget = useAppStore((s) => s.openSettingsTarget)
  // The menu mounts only while open, so both tiers fetch once per open; heavy
  // stays preferred while it has a launchable candidate, standard is the
  // display fallback — the same order resolveBotLaunchTarget walks.
  const heavyQuota = useQuotaRoutingRecommendation({ enabled: true, taskTier: 'heavy' })
  const standardQuota = useQuotaRoutingRecommendation({ enabled: true, taskTier: 'standard' })

  const openAgentSettings = useCallback(() => {
    openSettingsTarget({ pane: 'agents', repoId: null })
    openSettingsPage()
  }, [openSettingsPage, openSettingsTarget])

  const quotaRecommendations = selectBotMenuQuotaRecommendations({
    heavy: heavyQuota,
    standard: standardQuota,
    detectedAgents: detectedIds,
    disabledTuiAgents: disabledAgents
  })

  const enabledDetectedIds = detectedIds ? filterEnabledTuiAgents(detectedIds, disabledAgents) : []
  const ordered = detectedIds ? orderAgents(defaultAgent, enabledDetectedIds) : []
  const recommendedAgent = quotaRecommendations?.topCandidate?.agent
  const agents =
    isTuiAgent(recommendedAgent) && ordered.includes(recommendedAgent)
      ? [recommendedAgent, ...ordered.filter((id) => id !== recommendedAgent)]
      : ordered

  return (
    <>
      {agents.length === 0 ? (
        <DropdownMenuItem disabled>
          {detectedIds && detectedIds.length > 0
            ? translate('auto.components.bot.BotNewTabMenu.noEnabledAgents', 'No enabled agents')
            : translate('auto.components.bot.BotNewTabMenu.noAgentsDetected', 'No agents detected')}
        </DropdownMenuItem>
      ) : null}
      {agents.map((agent) => {
        const entry = getAgentCatalog().find((a) => a.id === agent)
        const label = entry?.label ?? agent
        const recommendation = resolveTabAgentRowRecommendation(
          agent,
          quotaRecommendations,
          BOT_WORKTREE_ID
        )
        const quotaHint = quotaRecommendations?.byAgent.get(agent) ?? null
        const rowTooltip = agentRowQuotaTooltip(recommendation, quotaHint)
        const launchTitle =
          actionTitle?.(agent, label) ??
          translate(
            'auto.components.bot.BotNewTabMenu.launchAgent',
            'Launch {{value0}} in a new BOT session',
            { value0: label }
          )
        const item = (
          <DropdownMenuItem
            onSelect={() => onLaunchAgent(agent)}
            // The quota tooltip replaces the native title so hover never double-prompts.
            title={rowTooltip ? undefined : launchTitle}
            aria-description={rowTooltip}
          >
            {recommendation ? (
              // The two-line row is taller than the icon; keep the icon on the label's line.
              <span className="mt-0.5 self-start">
                <AgentIcon agent={agent} size={14} />
              </span>
            ) : (
              <AgentIcon agent={agent} size={14} />
            )}
            {recommendation ? (
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <AgentRowRecommendedBadge />
                </span>
                <span className="truncate text-[10px] leading-4 text-muted-foreground">
                  <AgentRowRecommendedSummary recommendation={recommendation} />
                </span>
              </span>
            ) : (
              <span
                className={cn(
                  'flex min-w-0 flex-1 items-center gap-2',
                  quotaHint?.isCooldownOrFull && 'opacity-60'
                )}
              >
                <span className="min-w-0 flex-1 truncate">{label}</span>
                <AgentRowPoolWarning hint={quotaHint} />
              </span>
            )}
          </DropdownMenuItem>
        )
        if (!rowTooltip) {
          return <React.Fragment key={agent}>{item}</React.Fragment>
        }
        return (
          <Tooltip key={agent}>
            <TooltipTrigger asChild>{item}</TooltipTrigger>
            <TooltipContent side="right" className="max-w-72 whitespace-pre-line">
              {`${launchTitle}\n${rowTooltip}`}
            </TooltipContent>
          </Tooltip>
        )
      })}
      {showSettings ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={openAgentSettings}>
            <SettingsIcon className="size-4" />
            {translate('auto.components.bot.BotNewTabMenu.agentSettings', 'Agent settings…')}
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  )
}

/**
 * The BOT tab bar's "+" affordance: an agent picker that mirrors the project
 * tab bar's QuickLaunch menu (detected agents, quota recommendation badges,
 * pool warnings, Agent settings footer) but launches through the BOT path —
 * `onLaunchAgent` resolves the routed target and cold-start SCOREBOARD prompt
 * in bot-tab-actions rather than this menu owning launch mechanics.
 */
export function BotNewTabMenu({
  onLaunchAgent
}: {
  onLaunchAgent: (agent: TuiAgent) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const pendingLaunchRef = useRef(false)

  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next)
    if (next) {
      pendingLaunchRef.current = false
    }
  }, [])

  const handleLaunchAgent = useCallback(
    (agent: TuiAgent) => {
      // Radix restores focus to the trigger on close; the BOT launch path
      // activates the new tab and focuses its terminal instead.
      pendingLaunchRef.current = true
      onLaunchAgent(agent)
    },
    [onLaunchAgent]
  )

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange} modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent/50 hover:text-foreground"
          // Why: aria-label matches the tooltip so E2E can locate the "+" via getByRole.
          aria-label={translate('auto.components.bot.BotTabBar.newTab', 'New BOT session')}
          title={translate('auto.components.bot.BotTabBar.newTab', 'New BOT session')}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        sideOffset={6}
        onCloseAutoFocus={(event) => {
          if (pendingLaunchRef.current) {
            event.preventDefault()
            pendingLaunchRef.current = false
          }
        }}
      >
        <BotAgentMenuItems onLaunchAgent={handleLaunchAgent} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
