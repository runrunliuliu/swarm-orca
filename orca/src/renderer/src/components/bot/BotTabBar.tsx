import React from 'react'
import { Plus, X } from 'lucide-react'
import { AgentStateDot, type AgentDotState } from '@/components/AgentStateDot'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { BotTabLifecycle } from './bot-tab-lifecycle'

function dotStateForLifecycle(lifecycle: BotTabLifecycle | undefined): AgentDotState {
  if (!lifecycle) {
    return 'idle'
  }
  if (lifecycle.work === 'working') {
    return 'working'
  }
  if (lifecycle.work === 'waiting') {
    return 'waiting'
  }
  return lifecycle.pty === 'exited' ? 'done' : 'idle'
}

export function BotTabBar({
  tabs,
  activeTabId,
  lifecycleByTabId,
  pendingCloseTabId,
  onActivate,
  onNewTab,
  onRequestClose,
  onConfirmClose,
  onCancelClose
}: {
  tabs: readonly TerminalTab[]
  activeTabId: string | null
  lifecycleByTabId: Record<string, BotTabLifecycle>
  pendingCloseTabId: string | null
  onActivate: (tabId: string) => void
  onNewTab: () => void
  onRequestClose: (tabId: string) => void
  onConfirmClose: (tabId: string) => void
  onCancelClose: () => void
}): React.JSX.Element {
  const pendingTab = pendingCloseTabId
    ? (tabs.find((tab) => tab.id === pendingCloseTabId) ?? null)
    : null
  return (
    <div
      className="flex min-h-0 shrink-0 flex-col border-b border-border bg-card"
      data-bot-tab-bar=""
    >
      <div className="flex h-9 min-w-0 items-center gap-1 px-2">
        <div className="flex min-w-0 flex-[0_1_auto] items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => {
            const active = tab.id === activeTabId
            const label = tab.customTitle ?? tab.title
            return (
              <div
                key={tab.id}
                className={cn(
                  'group flex min-w-0 max-w-56 shrink-0 items-center rounded-md border text-xs',
                  active
                    ? 'border-border bg-accent text-accent-foreground'
                    : 'border-transparent text-muted-foreground hover:bg-accent/50'
                )}
              >
                <button
                  type="button"
                  onClick={() => onActivate(tab.id)}
                  aria-current={active ? 'page' : undefined}
                  className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1.5 text-left"
                  data-bot-tab-id={tab.id}
                >
                  <AgentStateDot
                    state={dotStateForLifecycle(lifecycleByTabId[tab.id])}
                    size="sm"
                    title={null}
                  />
                  <span className="min-w-0 truncate">{label}</span>
                </button>
                <button
                  type="button"
                  aria-label={translate(
                    'auto.components.bot.BotTabBar.closeTab',
                    'Close {{title}}',
                    { title: label }
                  )}
                  className="mr-1 rounded-sm p-0.5 text-muted-foreground opacity-70 hover:bg-destructive/15 hover:text-destructive hover:opacity-100"
                  onClick={(event) => {
                    event.stopPropagation()
                    onRequestClose(tab.id)
                  }}
                >
                  <X className="size-3" />
                </button>
              </div>
            )
          })}
        </div>
        <button
          type="button"
          aria-label={translate(
            'auto.components.bot.BotTabBar.newTab',
            'New BOT session'
          )}
          onClick={onNewTab}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Plus className="size-4" />
        </button>
      </div>
      {pendingTab ? (
        <div
          role="alertdialog"
          aria-label={translate(
            'auto.components.bot.BotTabBar.closeConfirmTitle',
            'Close running BOT session?'
          )}
          className="flex items-center justify-between gap-3 border-t border-border px-3 py-2 text-xs"
        >
          <span className="min-w-0 truncate">
            {translate(
              'auto.components.bot.BotTabBar.closeConfirmDescription',
              '“{{title}}” is still running. Close it anyway?',
              { title: pendingTab.customTitle ?? pendingTab.title }
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              className="rounded-md px-2 py-1 text-muted-foreground hover:bg-accent"
              onClick={onCancelClose}
            >
              {translate('auto.components.bot.BotTabBar.cancel', 'Cancel')}
            </button>
            <button
              type="button"
              className="rounded-md bg-destructive px-2 py-1 text-destructive-foreground hover:bg-destructive/90"
              onClick={() => onConfirmClose(pendingTab.id)}
            >
              {translate('auto.components.bot.BotTabBar.confirmClose', 'Close tab')}
            </button>
          </span>
        </div>
      ) : null}
    </div>
  )
}
