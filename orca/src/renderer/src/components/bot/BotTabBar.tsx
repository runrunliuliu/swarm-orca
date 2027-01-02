import React from 'react'
import { X } from 'lucide-react'
import { AgentStateDot, type AgentDotState } from '@/components/AgentStateDot'
import { Input } from '@/components/ui/input'
import { isImeCompositionKeyDown } from '@/lib/ime-composition-keyboard-event'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import type { BotTabLifecycle } from './bot-tab-lifecycle'
import type { BotTabTitleInfo } from './bot-tab-title'
import { useSortableTabRename } from '../tab-bar/use-sortable-tab-rename'
import { BotNewTabMenu } from './BotNewTabMenu'

function dotStateForLifecycle(lifecycle: BotTabLifecycle | undefined): AgentDotState {
  return lifecycle?.work ?? 'idle'
}

function fallbackTitleInfo(tab: TerminalTab): BotTabTitleInfo {
  const label = tab.customTitle ?? tab.title
  return { label, tooltip: label, seed: tab.customTitle ?? tab.title }
}

function BotTab({
  tab,
  active,
  lifecycle,
  titleInfo,
  onActivate,
  onRequestClose,
  onSetCustomTitle
}: {
  tab: TerminalTab
  active: boolean
  lifecycle: BotTabLifecycle | undefined
  titleInfo: BotTabTitleInfo
  onActivate: (tabId: string) => void
  onRequestClose: (tabId: string) => void
  onSetCustomTitle: (tabId: string, title: string | null) => void
}): React.JSX.Element {
  const {
    isEditing,
    renameValue,
    setRenameValue,
    handleRenameOpen,
    commitRename,
    cancelRename,
    setRenameInputElement
  } = useSortableTabRename({
    tabId: tab.id,
    title: titleInfo.seed,
    customTitle: tab.customTitle,
    onSetCustomTitle
  })
  const label = titleInfo.label
  return (
    <div
      className={cn(
        'group flex min-w-0 max-w-56 shrink-0 items-center rounded-md border text-xs',
        active
          ? 'border-border bg-accent text-accent-foreground'
          : 'border-transparent text-muted-foreground hover:bg-accent/50'
      )}
    >
      {isEditing ? (
        <Input
          ref={setRenameInputElement}
          data-tab-rename-input="true"
          value={renameValue}
          aria-label={translate(
            'auto.components.bot.BotTabBar.renameTab',
            'Rename BOT tab {{value0}}',
            { value0: label }
          )}
          onChange={(event) => setRenameValue(event.target.value)}
          onBlur={commitRename}
          onKeyDown={(event) => {
            // Why: an Enter confirming a CJK IME candidate must not commit the rename; wait for a non-composition Enter.
            if (isImeCompositionKeyDown(event)) {
              return
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              commitRename()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              cancelRename()
            }
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onAuxClick={(event) => event.stopPropagation()}
          className="mx-1 h-6 w-28 min-w-0"
        />
      ) : (
        <button
          type="button"
          onClick={() => onActivate(tab.id)}
          onDoubleClick={handleRenameOpen}
          aria-current={active ? 'page' : undefined}
          className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1.5 text-left"
          title={titleInfo.tooltip}
          data-bot-tab-id={tab.id}
        >
          <span className="relative inline-flex shrink-0 items-center">
            <AgentStateDot state={dotStateForLifecycle(lifecycle)} size="sm" title={null} />
            {lifecycle?.unread ? (
              <span
                data-bot-tab-unread-alert=""
                className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-unread-badge ring-1 ring-card"
                aria-hidden="true"
              />
            ) : null}
          </span>
          <span className="min-w-0 truncate">{label}</span>
        </button>
      )}
      {!isEditing ? (
        <button
          type="button"
          aria-label={translate('auto.components.bot.BotTabBar.closeTab', 'Close {{title}}', {
            title: label
          })}
          className="mr-1 rounded-sm p-0.5 text-muted-foreground opacity-70 hover:bg-destructive/15 hover:text-destructive hover:opacity-100"
          onClick={(event) => {
            event.stopPropagation()
            onRequestClose(tab.id)
          }}
        >
          <X className="size-3" />
        </button>
      ) : null}
    </div>
  )
}

export function BotTabBar({
  tabs,
  activeTabId,
  lifecycleByTabId,
  pendingCloseTabId,
  titleInfoByTabId,
  onActivate,
  onNewTab,
  onRequestClose,
  onConfirmClose,
  onCancelClose,
  onSetCustomTitle,
  trailing,
  rightInset
}: {
  tabs: readonly TerminalTab[]
  activeTabId: string | null
  lifecycleByTabId: Record<string, BotTabLifecycle>
  pendingCloseTabId: string | null
  /** Resolved label/tooltip/seed per tab; missing entries fall back to the raw title. */
  titleInfoByTabId?: Record<string, BotTabTitleInfo>
  onActivate: (tabId: string) => void
  onNewTab: (agent: TuiAgent) => void
  onRequestClose: (tabId: string) => void
  onConfirmClose: (tabId: string) => void
  onCancelClose: () => void
  onSetCustomTitle: (tabId: string, title: string | null) => void
  trailing?: React.ReactNode
  rightInset?: string
}): React.JSX.Element {
  const pendingTab = pendingCloseTabId
    ? (tabs.find((tab) => tab.id === pendingCloseTabId) ?? null)
    : null
  const pendingTitle = pendingTab
    ? (titleInfoByTabId?.[pendingTab.id]?.label ?? pendingTab.customTitle ?? pendingTab.title)
    : null
  return (
    <div
      className="flex min-h-0 shrink-0 flex-col border-b border-border bg-card"
      data-bot-tab-bar=""
    >
      <div
        className="flex h-9 min-w-0 items-center gap-1 px-2"
        style={rightInset ? { paddingRight: rightInset } : undefined}
      >
        {tabs.length === 0 ? (
          <span className="shrink-0 px-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            {translate('auto.components.bot.BotTabBar.botLabel', 'BOT')}
          </span>
        ) : null}
        <div className="flex min-w-0 flex-[0_1_auto] items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => (
            <BotTab
              key={tab.id}
              tab={tab}
              active={tab.id === activeTabId}
              lifecycle={lifecycleByTabId[tab.id]}
              titleInfo={titleInfoByTabId?.[tab.id] ?? fallbackTitleInfo(tab)}
              onActivate={onActivate}
              onRequestClose={onRequestClose}
              onSetCustomTitle={onSetCustomTitle}
            />
          ))}
        </div>
        <BotNewTabMenu onLaunchAgent={onNewTab} />
        {trailing ? (
          <>
            <span className="min-w-0 flex-1" />
            {trailing}
          </>
        ) : null}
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
              { title: pendingTitle ?? '' }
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
