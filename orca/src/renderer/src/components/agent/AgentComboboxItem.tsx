import React from 'react'
import { Check, Star } from 'lucide-react'
import { CommandItem } from '@/components/ui/command'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import type { AgentQuotaHint } from '@/hooks/useQuotaRoutingRecommendation'
import type { AgentRowRecommendation } from './agent-row-recommendation'
import {
  AgentRowPoolWarning,
  AgentRowRecommendedBadge,
  AgentRowRecommendedSummary,
  agentRowQuotaTooltip
} from './agent-row-quota-annotations'

export type AgentComboboxItemProps = {
  itemValue: string
  isChecked: boolean
  isDefault: boolean
  onSelect: () => void
  onSetDefault?: () => void
  icon: React.ReactNode
  label: string
  quotaHint?: AgentQuotaHint
  recommendation?: AgentRowRecommendation
}

export function AgentIconLabel({
  icon,
  label
}: {
  icon: React.ReactNode
  label: string
}): React.JSX.Element {
  return (
    <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
      <span className="inline-flex size-3.5 shrink-0 items-center justify-center [&_img]:size-3.5 [&_svg]:size-3.5!">
        {icon}
      </span>
      <span className="truncate leading-none">{label}</span>
    </span>
  )
}

export function AgentDefaultContextMenu({
  children,
  isDefault,
  onSetDefault
}: {
  children: React.ReactNode
  isDefault: boolean
  onSetDefault?: () => void
}): React.ReactNode {
  if (!onSetDefault) {
    return children
  }
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="z-[70]">
        <ContextMenuItem onSelect={onSetDefault} disabled={isDefault}>
          <Star className="size-3.5" />
          {isDefault
            ? translate('auto.components.agent.AgentCombobox.1b0d6965fa', 'Current default')
            : translate('auto.components.agent.AgentCombobox.9c6b59fe58', 'Set as default')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

export function AgentComboboxItem({
  itemValue,
  isChecked,
  isDefault,
  onSelect,
  onSetDefault,
  icon,
  label,
  quotaHint,
  recommendation
}: AgentComboboxItemProps): React.ReactNode {
  // Why: a recommended row's tooltip and text come from topCandidate, so it never mixes pools.
  const tooltip = agentRowQuotaTooltip(recommendation, quotaHint)
  const row = (
    <CommandItem
      value={itemValue}
      onSelect={onSelect}
      title={tooltip}
      className="items-center gap-2 px-3 py-1.5"
    >
      <Check
        className={cn(
          'size-4 shrink-0 text-foreground',
          isChecked ? 'opacity-100' : 'opacity-0',
          // Why self-start+mt-0.5 instead of items-start on CommandItem: editing
          // that line's className would re-surface its pre-existing spacing
          // findings in the changed-lines design gate; per-child align-self
          // gives the same top alignment for the Check and the text column.
          recommendation && 'mt-0.5 self-start'
        )}
      />
      {recommendation ? (
        <span className="inline-flex min-w-0 flex-1 flex-col self-start">
          <span className="flex min-w-0 items-center gap-2">
            <AgentIconLabel icon={icon} label={label} />
            <AgentRowRecommendedBadge className="ml-auto" />
          </span>
          <span className="truncate pl-5 text-[10px] text-muted-foreground">
            <AgentRowRecommendedSummary recommendation={recommendation} />
          </span>
        </span>
      ) : (
        <span
          className={cn(
            'inline-flex min-w-0 flex-1 items-center gap-2',
            quotaHint?.isCooldownOrFull && 'opacity-60'
          )}
        >
          <AgentIconLabel icon={icon} label={label} />
          <AgentRowPoolWarning hint={quotaHint} />
        </span>
      )}
    </CommandItem>
  )
  return (
    // Why: z-[70] sits above PopoverContent's z-[60] so the right-click menu
    // renders in front of the still-open combobox popover instead of behind it.
    <AgentDefaultContextMenu isDefault={isDefault} onSetDefault={onSetDefault}>
      {row}
    </AgentDefaultContextMenu>
  )
}
