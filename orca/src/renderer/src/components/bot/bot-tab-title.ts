import { deriveGeneratedTabTitle } from '../../../../shared/agent-tab-title'
import { stripLeadingAgentTitleDecoration } from '../../../../shared/agent-title-decoration'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import { resolveTerminalTabTitle } from '../../../../shared/tab-title-resolution'

const DEFAULT_TERMINAL_TITLE_RE = /^terminal \d+$/i

/** "Terminal 3"-style ordinal labels are placeholders, not conversation names. */
function isDefaultTerminalTitle(title: string): boolean {
  return DEFAULT_TERMINAL_TITLE_RE.test(title.trim())
}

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
  const rawTask = custom ? '' : (args.taskTitle?.trim() ?? '')
  // A persisted "Terminal N" task title is an auto-create placeholder, not a
  // name; it must not mask the dynamic titles resolved below.
  const task = rawTask && !isDefaultTerminalTitle(rawTask) ? rawTask : ''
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
    resolveTerminalTabTitle(resolvedTab, args.generatedTitlesEnabled, liveTitle) ||
    tab.title ||
    rawTask
  const display = resolveTerminalTabTitle(
    resolvedTab,
    args.generatedTitlesEnabled,
    liveTitle,
    activity
  )
  const label = display || tab.title || rawTask
  const tooltip = activity && label !== seed ? `${seed} · ${activity}` : label
  return { label, tooltip, seed }
}

/**
 * Title to persist when auto-creating a BotTask for a tab: the same dynamic
 * precedence the tab chip shows (manual rename → vault/generated/live title),
 * minus placeholders. When nothing semantic survives, mine the recent
 * conversation excerpt before falling back to 'BOT' — a raw "Terminal N" must
 * never be frozen into task.json.
 */
export function resolveBotTaskTitle(args: {
  tab: BotTabTitleInput | undefined
  generatedTitlesEnabled: boolean
  /** Recent terminal text; only consulted when the tab has no semantic title. */
  conversation?: string
}): string {
  const tab = args.tab
  const liveTitle =
    tab?.launchAgent && tab.title
      ? stripLeadingAgentTitleDecoration(tab.title).trim()
      : (tab?.title?.trim() ?? '')
  const semantic =
    tab?.customTitle?.trim() ||
    tab?.quickCommandLabel?.trim() ||
    tab?.aiVaultTitle?.title.trim() ||
    (args.generatedTitlesEnabled ? tab?.generatedTitle?.trim() : '') ||
    (liveTitle && !isDefaultTerminalTitle(liveTitle) ? liveTitle : '')
  if (semantic) {
    return semantic.slice(0, 160)
  }
  const mined = args.conversation ? deriveGeneratedTabTitle(args.conversation) : null
  return mined ?? 'BOT'
}
