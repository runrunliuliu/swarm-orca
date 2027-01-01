import React from 'react'
import { ArrowRightLeft } from 'lucide-react'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { BotAgentMenuItems } from './BotNewTabMenu'

/**
 * The Flush & Relay entry point in the BOT header: a default routed-target
 * item plus the detected-agent picker (same rows as the new-tab menu) and the
 * "close source tab after relay" opt-in. Selection only reports intent — the
 * relay state machine lives in use-bot-sessions.
 */
export function BotRelayMenu({
  tabId,
  disabled,
  active,
  closeSource,
  onCloseSourceChange,
  onRelay
}: {
  tabId: string
  disabled: boolean
  /** True while this tab's relay is running; pulses the trigger icon. */
  active: boolean
  closeSource: boolean
  onCloseSourceChange: (closeSource: boolean) => void
  onRelay: (tabId: string, options?: { agent?: TuiAgent; closeSource?: boolean }) => void
}): React.JSX.Element {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={translate(
            'auto.components.bot.BotHeaderBar.flushAndRelay',
            'Flush & relay session'
          )}
          disabled={disabled}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <ArrowRightLeft className={cn('size-3.5', active && 'animate-pulse')} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem onSelect={() => onRelay(tabId, { closeSource })}>
          {translate(
            'auto.components.bot.BotHeaderBar.relayRecommended',
            'Flush & relay — latest recommendation'
          )}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <BotAgentMenuItems
          onLaunchAgent={(agent) => onRelay(tabId, { agent, closeSource })}
          actionTitle={(_agent, label) =>
            translate('auto.components.bot.BotHeaderBar.relayToAgent', 'Flush & relay to {{value0}}', {
              value0: label
            })
          }
          showSettings={false}
        />
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem
          checked={closeSource}
          onCheckedChange={(checked) => onCloseSourceChange(checked === true)}
        >
          {translate(
            'auto.components.bot.BotHeaderBar.relayCloseSource',
            'Close source tab after relay'
          )}
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
