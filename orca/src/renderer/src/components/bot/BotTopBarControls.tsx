import React, { useState } from 'react'
import { Maximize2, PanelRight, X } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import type { BotViewMode } from '../../../../shared/ui-chrome-types'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { BotBriefingCard } from './BotBriefingCard'

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: WebkitAppRegion is an Electron drag-region property that csstype does not declare.
const NO_DRAG_STYLE = { WebkitAppRegion: 'no-drag' } as React.CSSProperties

function PresentationButton({
  label,
  onClick,
  children
}: {
  label: string
  onClick: () => void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
      style={NO_DRAG_STYLE}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

export function BotTopBarControls({
  isActive,
  presentation
}: {
  isActive: boolean
  presentation: BotViewMode
}): React.JSX.Element {
  const briefing = useAppStore((state) => state.botBriefing)
  const unread = useAppStore((state) => state.botBriefingUnread)
  const setBotViewPresentation = useAppStore((state) => state.setBotViewPresentation)
  const [open, setOpen] = useState(false)
  const [seen, setSeen] = useState<{ isActive: boolean; unread: boolean } | null>(null)

  // Adjust during render (the documented alternative to setState-in-effect): the
  // unread edge auto-opens once, the card's mount clears unread without closing,
  // and deactivating the surface force-closes the portaled panel.
  if (seen === null || seen.isActive !== isActive || seen.unread !== unread) {
    setSeen({ isActive, unread })
    if (!isActive) {
      setOpen(false)
    } else if (unread) {
      setOpen(true)
    }
  }

  const briefingDate = briefing?.date.slice(5)
  const briefingLabel = briefingDate
    ? translate('auto.components.bot.BotTopBarControls.briefingDate', 'Briefing · {{date}}', {
        date: briefingDate
      })
    : translate('auto.components.bot.BotTopBarControls.briefing', 'Briefing')

  return (
    <div className="flex shrink-0 items-center gap-1" style={NO_DRAG_STYLE}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={translate(
              'auto.components.bot.BotTopBarControls.briefingAria',
              'Daily briefing'
            )}
            title={briefingLabel}
            className="flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-border px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            style={NO_DRAG_STYLE}
          >
            <span className="max-w-24 truncate">{briefingLabel}</span>
            {unread ? (
              <span
                data-bot-briefing-unread=""
                className="size-1.5 shrink-0 rounded-full bg-unread-badge"
                aria-hidden="true"
              />
            ) : null}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={6}
          className="w-[22rem] max-w-[calc(100vw-2rem)]"
          // Why: focus can move to the terminal or other chrome without the user
          // dismissing the briefing; outside pointer clicks and Escape still close.
          onFocusOutside={(event) => event.preventDefault()}
        >
          <BotBriefingCard isActive={isActive} />
        </PopoverContent>
      </Popover>
      {presentation === 'drawer' ? (
        <PresentationButton
          label={translate(
            'auto.components.bot.BotTopBarControls.expand',
            'Expand BOT to fullscreen'
          )}
          onClick={() => setBotViewPresentation('fullscreen')}
        >
          <Maximize2 className="size-3.5" />
        </PresentationButton>
      ) : (
        <PresentationButton
          label={translate(
            'auto.components.bot.BotTopBarControls.dock',
            'Dock BOT as side drawer'
          )}
          onClick={() => setBotViewPresentation('drawer')}
        >
          <PanelRight className="size-3.5" />
        </PresentationButton>
      )}
      <PresentationButton
        label={translate('auto.components.bot.BotTopBarControls.hide', 'Hide BOT')}
        onClick={() => setBotViewPresentation('hidden')}
      >
        <X className="size-3.5" />
      </PresentationButton>
    </div>
  )
}
