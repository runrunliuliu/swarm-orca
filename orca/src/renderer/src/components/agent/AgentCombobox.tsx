import React, { useCallback, useMemo, useState } from 'react'
import { ArrowRight, Check, ChevronsUpDown, Sparkles, Star, Terminal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList
} from '@/components/ui/command'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { AgentIcon, type AgentCatalogEntry } from '@/lib/agent-catalog'
import {
  agentPickerBlankTerminalMatches,
  getAgentPickerCommandValue,
  searchAgentPickerEntries
} from '@/lib/agent-picker-search'
import { cn } from '@/lib/utils'
import type { TuiAgent } from '../../../../shared/tui-agent'
import type { RankedCandidate } from '../../../../shared/agent-quota-routing-types'
import {
  createAgentComboboxCommandState,
  resolveAgentComboboxCommandState,
  updateAgentComboboxCommandValue
} from './agent-combobox-command-state'
import { translate } from '@/i18n/i18n'
import {
  formatPoolHintTooltip,
  useQuotaRoutingRecommendation,
  type AgentQuotaHint
} from '@/hooks/useQuotaRoutingRecommendation'

type DefaultAgentPreference = TuiAgent | 'blank' | null

type AgentComboboxProps = {
  agents: AgentCatalogEntry[]
  value: TuiAgent | null
  onValueChange: (agent: TuiAgent | null) => void
  onValueSelected?: (agent: TuiAgent | null) => void
  /** Optional handler invoked when the user clicks the top quota-routing
   *  recommendation banner; receives the agent id and recommended model/profile. */
  onRecommendedSelect?: (agent: TuiAgent, profile: string) => void
  onOpenManageAgents?: () => void
  /** Current saved default agent preference. Used to render a subtle "default"
   *  indicator in the list and to tell which right-click menu item is the
   *  currently-applied choice. */
  defaultAgent?: DefaultAgentPreference
  /** Optional handler for right-click "Set as default" action. When provided,
   *  the selected trigger and each list item get a context menu. */
  onSetDefault?: (agent: DefaultAgentPreference) => void
  triggerClassName?: string
  /** When set, pressing Enter on the closed combobox trigger invokes this
   *  instead of opening the popover — lets the parent form treat the Agent
   *  field as the last keyboard-submit step. */
  onTriggerEnter?: () => void
  allowNarrowTrigger?: boolean
  allowBlankTerminal?: boolean
  emptyLabel?: string
}

const BLANK_VALUE = '__none__'
const TRIGGER_MIN_WIDTH_CLASS = '!min-w-[260px]'

type ItemRenderArgs = {
  key: string
  itemValue: string
  isChecked: boolean
  isDefault: boolean
  onSelect: () => void
  onSetDefault?: () => void
  icon: React.ReactNode
  label: string
  quotaHint?: AgentQuotaHint
}

type AgentDefaultContextMenuProps = {
  children: React.ReactNode
  isDefault: boolean
  onSetDefault?: () => void
}

function AgentIconLabel({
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

function AgentDefaultContextMenu({
  children,
  isDefault,
  onSetDefault
}: AgentDefaultContextMenuProps): React.ReactNode {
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

function renderItem({
  key,
  itemValue,
  isChecked,
  isDefault,
  onSelect,
  onSetDefault,
  icon,
  label,
  quotaHint
}: ItemRenderArgs): React.ReactNode {
  const tooltip = quotaHint ? formatPoolHintTooltip(quotaHint.candidate, quotaHint.pool) : undefined
  const row = (
    <CommandItem
      key={key}
      value={itemValue}
      onSelect={onSelect}
      title={tooltip}
      className="items-center gap-2 px-3 py-1.5"
    >
      <Check
        className={cn('size-4 shrink-0 text-foreground', isChecked ? 'opacity-100' : 'opacity-0')}
      />
      <span
        className={cn(
          'inline-flex min-w-0 flex-1 items-center gap-2',
          quotaHint?.isCooldownOrFull && 'opacity-60'
        )}
      >
        <AgentIconLabel icon={icon} label={label} />
        {quotaHint?.isTopRecommended ? (
          <span
            className="ml-auto shrink-0 rounded bg-accent px-1.5 py-0.5 text-[10px] font-medium text-accent-foreground"
            data-testid="agent-combobox-recommended-badge"
          >
            {translate('auto.components.agent.AgentCombobox.recommended', 'Recommended')}
          </span>
        ) : quotaHint?.isCooldownOrFull ? (
          <span
            className="ml-auto shrink-0 truncate max-w-[9rem] rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
            data-testid="agent-combobox-pool-warning"
          >
            {quotaHint.candidate.summary}
          </span>
        ) : null}
      </span>
    </CommandItem>
  )
  return (
    // Why: z-[70] sits above PopoverContent's z-[60] so the right-click menu
    // renders in front of the still-open combobox popover instead of behind it.
    <AgentDefaultContextMenu key={key} isDefault={isDefault} onSetDefault={onSetDefault}>
      {row}
    </AgentDefaultContextMenu>
  )
}

function recommendedLaunchModel(agent: TuiAgent, candidate: RankedCandidate): string {
  // Why: a codex profile name is a TOML alias, not a model id; launching `-m <alias>` would fail.
  if (candidate.modelId) {
    return candidate.modelId
  }
  return agent === 'codex' ? 'default' : candidate.profile
}

export default function AgentCombobox({
  agents,
  value,
  onValueChange,
  onValueSelected,
  onRecommendedSelect,
  onOpenManageAgents,
  defaultAgent,
  onSetDefault,
  triggerClassName,
  onTriggerEnter,
  allowNarrowTrigger = false,
  allowBlankTerminal = true,
  emptyLabel
}: AgentComboboxProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const quotaRecommendations = useQuotaRoutingRecommendation({ enabled: open })
  const topRecommendedAgentEntry = useMemo<AgentCatalogEntry | null>(() => {
    const topAgent = quotaRecommendations?.topCandidate?.agent
    if (!topAgent) {
      return null
    }
    return agents.find((agent) => agent.id === topAgent) ?? null
  }, [agents, quotaRecommendations])
  // Why: controlled cmdk selection so hovering the footer (which lives outside
  // the cmdk tree) can clear the list's highlighted item — otherwise cmdk keeps
  // the last-hovered agent visually selected while the mouse is on the footer.
  const [commandState, setCommandState] = useState(() => createAgentComboboxCommandState(''))
  const triggerRef = React.useRef<HTMLButtonElement | null>(null)
  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const focusFrameRef = React.useRef<number | null>(null)

  const selectedAgent = useMemo<AgentCatalogEntry | null>(
    () => (value ? (agents.find((agent) => agent.id === value) ?? null) : null),
    [agents, value]
  )
  const selectedDefaultPreference = value ?? (allowBlankTerminal ? 'blank' : null)
  const filteredAgents = useMemo(() => searchAgentPickerEntries(agents, query), [agents, query])
  const blankMatchesQuery = useMemo(
    () => allowBlankTerminal && agentPickerBlankTerminalMatches(query),
    [allowBlankTerminal, query]
  )
  const activeCommandValue = getAgentPickerCommandValue({
    blankValue: BLANK_VALUE,
    blankMatchesQuery,
    currentValue: value,
    filteredAgents,
    rawQuery: query
  })
  const resolvedCommandState = resolveAgentComboboxCommandState(
    commandState,
    open,
    activeCommandValue
  )
  if (resolvedCommandState !== commandState) {
    // Why: cmdk highlights should follow query/result changes before paint,
    // while manual hover selection remains intact until the active candidate changes.
    setCommandState(resolvedCommandState)
  }
  const commandValue = resolvedCommandState.commandValue

  const cancelFocusFrame = useCallback((): void => {
    if (focusFrameRef.current !== null) {
      cancelAnimationFrame(focusFrameRef.current)
      focusFrameRef.current = null
    }
  }, [])

  const setInputNode = useCallback(
    (node: HTMLInputElement | null): void => {
      if (node === null) {
        cancelFocusFrame()
      }
      inputRef.current = node
    },
    [cancelFocusFrame]
  )

  const setCommandValue = useCallback((nextCommandValue: string): void => {
    setCommandState((current) => updateAgentComboboxCommandValue(current, nextCommandValue))
  }, [])

  const focusSearchInput = useCallback(() => {
    cancelFocusFrame()
    focusFrameRef.current = requestAnimationFrame(() => {
      focusFrameRef.current = null
      const searchInput = inputRef.current
      if (!searchInput) {
        return
      }
      searchInput.focus()
      // Why: when a printable keydown on the trigger seeded the query, the user
      // expects the next keystroke to append to what they typed — not replace
      // it — so drop the caret at the end instead of selecting all.
      const end = searchInput.value.length
      searchInput.setSelectionRange(end, end)
    })
  }, [cancelFocusFrame])

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen)
      if (nextOpen) {
        setCommandState(createAgentComboboxCommandState(value ?? BLANK_VALUE))
        return
      }
      cancelFocusFrame()
      setQuery('')
    },
    [cancelFocusFrame, value]
  )

  const handleSelect = useCallback(
    (nextValue: TuiAgent | null) => {
      onValueChange(nextValue)
      setOpen(false)
      setQuery('')
      onValueSelected?.(nextValue)
    },
    [onValueChange, onValueSelected]
  )

  // Why: mirror RepoCombobox's trigger-keydown handling — the button-style
  // trigger treats the current value as a confirmed selection. Plain focus does
  // not open the dropdown. Only explicit intent opens: Arrow keys open without
  // filtering; a printable non-whitespace char opens AND seeds the search
  // query (treating the keystroke as the start of a new search).
  const handleTriggerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (open) {
        return
      }
      if (
        event.key === 'Enter' &&
        onTriggerEnter &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        event.preventDefault()
        onTriggerEnter()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setCommandState(createAgentComboboxCommandState(value ?? BLANK_VALUE))
        setOpen(true)
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) {
        return
      }
      if (event.key.length === 1 && /\S/.test(event.key)) {
        event.preventDefault()
        setCommandState(createAgentComboboxCommandState(value ?? BLANK_VALUE))
        setQuery(event.key)
        setOpen(true)
      }
    },
    [open, onTriggerEnter, value]
  )

  return (
    // Why: min-w-0 lets full-width form rows shrink; plain flex+items-center left the
    // trigger free to overflow its dialog column and look misaligned with Project/Name.
    <div className="min-w-0 w-full">
      <Popover open={open} onOpenChange={handleOpenChange}>
        <AgentDefaultContextMenu
          isDefault={
            selectedDefaultPreference !== null && defaultAgent === selectedDefaultPreference
          }
          onSetDefault={
            onSetDefault && selectedDefaultPreference !== null
              ? () => onSetDefault(selectedDefaultPreference)
              : undefined
          }
        >
          <PopoverTrigger asChild>
            <Button
              ref={triggerRef}
              type="button"
              variant="outline"
              role="combobox"
              aria-expanded={open}
              onKeyDown={handleTriggerKeyDown}
              className={cn(
                // Why: callers sometimes pass `min-w-0` for grid layouts, but
                // the compact trigger still needs room for "GitHub Copilot".
                // py-0 clears the default size's py-2 so icon+label center in h-8/h-9.
                'h-8 justify-between px-3 py-0 text-xs font-normal',
                triggerClassName,
                !allowNarrowTrigger && TRIGGER_MIN_WIDTH_CLASS
              )}
              data-agent-combobox-root="true"
            >
              {selectedAgent ? (
                <AgentIconLabel
                  icon={<AgentIcon agent={selectedAgent.id} size={14} />}
                  label={selectedAgent.label}
                />
              ) : (
                <AgentIconLabel
                  icon={<Terminal className="size-3.5" />}
                  label={
                    emptyLabel ??
                    translate('auto.components.agent.AgentCombobox.986f946354', 'Blank Terminal')
                  }
                />
              )}
              <ChevronsUpDown className="size-3.5 shrink-0 opacity-50" />
            </Button>
          </PopoverTrigger>
        </AgentDefaultContextMenu>
        <PopoverContent
          align="start"
          className={cn(
            'w-[var(--radix-popover-trigger-width)] p-0',
            !allowNarrowTrigger && 'min-w-[18rem]'
          )}
          data-agent-combobox-root="true"
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            focusSearchInput()
          }}
        >
          <Command shouldFilter={false} value={commandValue} onValueChange={setCommandValue}>
            <CommandInput
              ref={setInputNode}
              placeholder={translate(
                'auto.components.agent.AgentCombobox.48c6a5a9b4',
                'Search agents...'
              )}
              value={query}
              onValueChange={setQuery}
            />
            {topRecommendedAgentEntry && quotaRecommendations?.topCandidate ? (
              <button
                type="button"
                onClick={() => {
                  void window.api?.quotaRouting?.reserveLaunch(
                    quotaRecommendations.topCandidate!.poolId
                  )
                  if (onRecommendedSelect) {
                    onRecommendedSelect(
                      topRecommendedAgentEntry.id,
                      recommendedLaunchModel(
                        topRecommendedAgentEntry.id,
                        quotaRecommendations.topCandidate!
                      )
                    )
                    setOpen(false)
                    setQuery('')
                    onValueSelected?.(topRecommendedAgentEntry.id)
                    return
                  }
                  handleSelect(topRecommendedAgentEntry.id)
                }}
                onMouseDown={(event) => event.preventDefault()}
                title={formatPoolHintTooltip(
                  quotaRecommendations.topCandidate,
                  quotaRecommendations.topPool
                )}
                data-testid="agent-combobox-recommendation-banner"
                className="flex w-full items-center gap-1.5 border-b border-border bg-muted/40 px-3 py-1.5 text-left text-[11px] text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
              >
                <Sparkles className="size-3 shrink-0 text-foreground" />
                <span className="shrink-0 font-medium text-foreground">
                  {(() => {
                    const recommendedModel = recommendedLaunchModel(
                      topRecommendedAgentEntry.id,
                      quotaRecommendations.topCandidate
                    )
                    return onRecommendedSelect && recommendedModel !== 'default'
                      ? `${topRecommendedAgentEntry.label} (${recommendedModel})`
                      : topRecommendedAgentEntry.label
                  })()}
                </span>
                <span className="truncate">{quotaRecommendations.topCandidate.summary}</span>
              </button>
            ) : null}
            <CommandList>
              <CommandEmpty>
                {translate(
                  'auto.components.agent.AgentCombobox.579c768bde',
                  'No agents match your search.'
                )}
              </CommandEmpty>
              {blankMatchesQuery
                ? renderItem({
                    key: BLANK_VALUE,
                    itemValue: BLANK_VALUE,
                    isChecked: value === null,
                    isDefault: defaultAgent === 'blank',
                    onSelect: () => handleSelect(null),
                    onSetDefault: onSetDefault ? () => onSetDefault('blank') : undefined,
                    icon: <Terminal className="size-3.5" />,
                    label: translate(
                      'auto.components.agent.AgentCombobox.986f946354',
                      'Blank Terminal'
                    )
                  })
                : null}
              {filteredAgents.map((agent) =>
                renderItem({
                  key: agent.id,
                  itemValue: agent.id,
                  isChecked: value === agent.id,
                  isDefault: defaultAgent === agent.id,
                  onSelect: () => handleSelect(agent.id),
                  onSetDefault: onSetDefault ? () => onSetDefault(agent.id) : undefined,
                  icon: <AgentIcon agent={agent.id} />,
                  label: agent.label,
                  quotaHint: quotaRecommendations?.byAgent.get(agent.id)
                })
              )}
            </CommandList>
            {onOpenManageAgents ? (
              <div className="border-t border-border">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={onOpenManageAgents}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setCommandValue('')}
                  className="h-9 w-full justify-start rounded-none px-3 text-xs font-normal text-muted-foreground"
                >
                  {translate('auto.components.agent.AgentCombobox.19522e25ee', 'Manage agents')}
                  <ArrowRight className="ml-auto size-3" />
                </Button>
              </div>
            ) : null}
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  )
}
