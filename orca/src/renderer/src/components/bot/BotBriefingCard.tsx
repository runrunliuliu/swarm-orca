import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, ExternalLink, RefreshCw, Send } from 'lucide-react'
import type {
  BotBriefing,
  BotBriefingItem,
  BotBriefingSection,
  BotBriefingTarget
} from '../../../../shared/bot-briefing-types'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store'
import { deliverBotDraftText } from '@/lib/send-to-bot'

const SECTION_ORDER: BotBriefingSection['kind'][] = [
  'auto-evolve',
  'worktrees',
  'quota',
  'bot-tasks'
]

function sectionTitle(kind: BotBriefingSection['kind']): string {
  switch (kind) {
    case 'auto-evolve':
      return translate('auto.components.bot.BotBriefingCard.section.autoEvolve', 'Auto Evolve')
    case 'worktrees':
      return translate('auto.components.bot.BotBriefingCard.section.worktrees', 'Worktrees')
    case 'quota':
      return translate(
        'auto.components.bot.BotBriefingCard.section.quota',
        'Quota Routing'
      )
    case 'bot-tasks':
      return translate('auto.components.bot.BotBriefingCard.section.botTasks', 'BOT Tasks')
  }
}

function itemToneClass(tone: BotBriefingItem['tone']): string {
  if (tone === 'attention') {
    return 'text-destructive'
  }
  if (tone === 'warning') {
    return 'text-status-warning'
  }
  return 'text-foreground'
}

function briefingItemDraft(briefing: BotBriefing, section: BotBriefingSection, entry: BotBriefingItem): string {
  const parts = [
    translate('auto.components.bot.BotBriefingCard.draftPrefix', 'Daily briefing'),
    `(${briefing.date})`,
    '—',
    `${sectionTitle(section.kind)}:`,
    entry.title
  ]
  if (entry.detail) {
    parts.push(`— ${entry.detail}`)
  }
  return parts.join(' ')
}

export function BotBriefingCard({
  isActive = true
}: {
  isActive?: boolean
}): React.JSX.Element {
  const briefing = useAppStore((state) => state.botBriefing)
  const markRead = useAppStore((state) => state.markBotBriefingRead)
  const applyBriefing = useAppStore((state) => state.applyBotBriefing)
  const [collapsed, setCollapsed] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [draftError, setDraftError] = useState('')

  // Viewing the card is the read receipt: any briefing on screen clears the
  // sidebar unread dot. The container stays mounted while hidden, so the
  // receipt only counts when the BOT surface is actually active.
  useEffect(() => {
    if (isActive && briefing) {
      markRead()
    }
  }, [isActive, briefing?.generatedAt, briefing, markRead])

  const refresh = useCallback(() => {
    const api = window.api?.app
    if (!api?.refreshBotBriefing || refreshing) {
      return
    }
    setRefreshing(true)
    setDraftError('')
    void api
      .refreshBotBriefing()
      .then((next) => applyBriefing(next, false))
      .catch((error) => setDraftError(String(error)))
      .finally(() => setRefreshing(false))
  }, [applyBriefing, refreshing])

  const navigate = useCallback((target: BotBriefingTarget | undefined): void => {
    if (!target) {
      return
    }
    const state = useAppStore.getState()
    switch (target.kind) {
      case 'auto-evolve':
        state.openAutoEvolvePage({
          view: target.view,
          ...(target.decisionKey ? { decisionKey: target.decisionKey } : {})
        })
        break
      case 'worktree':
        state.revealWorktreeInSidebar(target.worktreeId)
        state.setActiveWorktree(target.worktreeId)
        break
      case 'quota-routing':
        state.openQuotaRoutingPage()
        break
      case 'bot-tasks':
        state.openBotPage()
        break
    }
  }, [])

  const sendToBot = useCallback(
    (section: BotBriefingSection, entry: BotBriefingItem) => {
      if (!briefing) {
        return
      }
      setDraftError('')
      void deliverBotDraftText(briefingItemDraft(briefing, section, entry)).then((result) => {
        if (result.status === 'failed') {
          setDraftError(
            translate(
              'auto.components.bot.BotBriefingCard.draftFailed',
              'Could not deliver the draft to a BOT session.'
            )
          )
        }
      })
    },
    [briefing]
  )

  const sections = SECTION_ORDER.map((kind) =>
    briefing?.sections.find((section) => section.kind === kind)
  ).filter((section): section is BotBriefingSection => section !== undefined)

  return (
    <section
      className="shrink-0 border-b border-border bg-card/50"
      data-bot-briefing-card=""
      aria-label={translate('auto.components.bot.BotBriefingCard.title', 'Daily briefing')}
    >
      <div className="flex items-center gap-2 px-3 py-1.5">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium hover:text-foreground"
          onClick={() => setCollapsed((value) => !value)}
          aria-expanded={!collapsed}
        >
          {collapsed ? (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">
            {translate('auto.components.bot.BotBriefingCard.title', 'Daily briefing')}
            {briefing ? (
              <span className="ml-1.5 font-normal text-muted-foreground">
                {briefing.date}
              </span>
            ) : null}
          </span>
        </button>
        <button
          type="button"
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={refresh}
          disabled={refreshing}
        >
          <RefreshCw className={cn('size-3', refreshing && 'animate-spin')} />
          {translate('auto.components.bot.BotBriefingCard.refresh', 'Refresh')}
        </button>
      </div>
      {draftError ? (
        <p className="px-3 pb-1 text-xs text-destructive" role="alert">
          {draftError}
        </p>
      ) : null}
      {collapsed ? null : briefing === null ? (
        <p className="px-3 pb-2 text-xs text-muted-foreground">
          {translate(
            'auto.components.bot.BotBriefingCard.empty',
            'No briefing yet — it is generated locally on a schedule, or refresh now.'
          )}
        </p>
      ) : (
        <div className="scrollbar-sleek flex max-h-64 flex-col gap-2 overflow-y-auto px-3 pb-2">
          {sections.map((section) => (
            <div key={section.kind} className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {sectionTitle(section.kind)}
              </p>
              {section.unavailable ? (
                <p className="text-xs text-muted-foreground/80">
                  {translate(
                    'auto.components.bot.BotBriefingCard.unavailable',
                    'Unavailable'
                  )}
                  {` — ${section.unavailable}`}
                </p>
              ) : section.items.length === 0 ? (
                <p className="text-xs text-muted-foreground/80">
                  {translate('auto.components.bot.BotBriefingCard.noItems', 'Nothing to report')}
                </p>
              ) : (
                <ul className="mt-0.5 flex flex-col gap-0.5">
                  {section.items.map((entry) => (
                    <li
                      key={entry.id}
                      className="group flex min-w-0 items-start gap-1.5 text-xs"
                    >
                      <span className={cn('min-w-0 flex-1', itemToneClass(entry.tone))}>
                        <span className="break-words">{entry.title}</span>
                        {entry.detail ? (
                          <span className="text-muted-foreground"> — {entry.detail}</span>
                        ) : null}
                      </span>
                      <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                        {entry.target ? (
                          <button
                            type="button"
                            className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                            title={translate(
                              'auto.components.bot.BotBriefingCard.open',
                              'Open'
                            )}
                            onClick={() => navigate(entry.target)}
                          >
                            <ExternalLink className="size-3" />
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                          title={translate(
                            'auto.components.bot.BotBriefingCard.deepDive',
                            'Send to current BOT conversation'
                          )}
                          onClick={() => sendToBot(section, entry)}
                        >
                          <Send className="size-3" />
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
