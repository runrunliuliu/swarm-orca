import { stripLeadingAgentTitleDecoration } from '../../../../shared/agent-title-decoration'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import { resolveTerminalTabTitle } from '../../../../shared/tab-title-resolution'

export type BotTabTitleInfo = {
  /** Text shown on the tab chip. */
  label: string
  /** Full title for the hover tooltip, including the activity summary. */
  tooltip: string
  /** Value seeded into the inline rename editor (no activity suffix). */
  seed: string
}

type BotTabTitleInput = Pick<
  TerminalTab,
  'customTitle' | 'quickCommandLabel' | 'aiVaultTitle' | 'generatedTitle' | 'title'
> & { launchAgent?: TerminalTab['launchAgent'] }

/**
 * BOT tab label precedence: customTitle (manual rename) → bound BotTask title →
 * the shared terminal-title resolution (chosen/vault/generated/live title) →
 * the raw tab title. Agent-decorated live titles are stripped before the shared
 * resolver sees them, matching how project tabs present the same signal.
 */
export function resolveBotTabTitle(args: {
  tab: BotTabTitleInput
  taskTitle?: string | null
  generatedTitlesEnabled: boolean
  activitySummary?: string
}): BotTabTitleInfo {
  const { tab } = args
  const activity = args.activitySummary?.trim() ?? ''
  const custom = tab.customTitle?.trim() ?? ''
  const task = custom ? '' : (args.taskTitle?.trim() ?? '')
  const hasAgent = Boolean(tab.launchAgent)
  const liveTitle =
    hasAgent && tab.title ? stripLeadingAgentTitleDecoration(tab.title) : (tab.title ?? '')

  if (custom || task) {
    const label = custom || task
    return {
      label,
      tooltip: activity ? `${label} · ${activity}` : label,
      seed: label
    }
  }

  const resolvedTab = { ...tab, title: liveTitle }
  const seed =
    resolveTerminalTabTitle(resolvedTab, args.generatedTitlesEnabled, liveTitle) || tab.title
  const display = resolveTerminalTabTitle(
    resolvedTab,
    args.generatedTitlesEnabled,
    liveTitle,
    activity
  )
  const label = display || tab.title
  const tooltip = activity && label !== seed ? `${seed} · ${activity}` : label
  return { label, tooltip, seed }
}
