import { useCallback, useRef } from 'react'
import { Maximize2, PanelRight, X } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import {
  BOT_DRAWER_MAX_WIDTH,
  BOT_DRAWER_MIN_WIDTH
} from '../../../../shared/constants'
import type { BotViewMode } from '../../../../shared/ui-chrome-types'

// Why: the drawer must leave the project column usable; cap drags so the row
// never collapses the workspace side below a readable terminal width.
const PROJECT_COLUMN_MIN_PX = 360

function clampDrawerWidth(width: number): number {
  const viewportCap = Math.max(BOT_DRAWER_MIN_WIDTH, window.innerWidth - PROJECT_COLUMN_MIN_PX)
  return Math.min(BOT_DRAWER_MAX_WIDTH, viewportCap, Math.max(BOT_DRAWER_MIN_WIDTH, width))
}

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
      onClick={onClick}
    >
      {children}
    </button>
  )
}

/**
 * Chrome for the BOT companion surface: presentation switcher (fullscreen ↔
 * drawer ↔ hidden) plus the drawer's left-edge drag handle. Rendered inside
 * BotViewContainer so the single mount keeps one chrome tree too.
 */
export function BotDrawerChrome({
  presentation
}: {
  presentation: BotViewMode
}): React.JSX.Element {
  const setBotViewPresentation = useAppStore((s) => s.setBotViewPresentation)
  const setBotDrawerWidth = useAppStore((s) => s.setBotDrawerWidth)
  const dragStateRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(
    null
  )

  const onHandlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) {
        return
      }
      const width = useAppStore.getState().botDrawerWidth
      dragStateRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width }
      event.currentTarget.setPointerCapture(event.pointerId)
      event.preventDefault()
    },
    []
  )

  const onHandlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      const drag = dragStateRef.current
      if (!drag || drag.pointerId !== event.pointerId) {
        return
      }
      // Why: the drawer docks on the right, so dragging left (clientX shrinks)
      // grows the panel; clamp keeps the project column usable.
      setBotDrawerWidth(clampDrawerWidth(drag.startWidth + (drag.startX - event.clientX)))
    },
    [setBotDrawerWidth]
  )

  const endDrag = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (dragStateRef.current?.pointerId === event.pointerId) {
      dragStateRef.current = null
    }
  }, [])

  const isDrawer = presentation === 'drawer'
  return (
    <>
      {isDrawer ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={translate(
            'auto.components.bot.BotDrawerChrome.resize',
            'Resize BOT drawer'
          )}
          className="group absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none"
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <div className="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-border" />
        </div>
      ) : null}
      {/* Why: h-9 in drawer mode keeps the bar at titlebar height; controls sit left
          of center so the RightSidebarToggle overlay (top-right) never covers them. */}
      <div
        className={`flex shrink-0 items-center gap-1 border-b border-border px-2 ${
          isDrawer ? 'h-9' : 'h-8'
        }`}
      >
        <span className="min-w-0 shrink-0 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          {translate('auto.components.bot.BotDrawerChrome.title', 'BOT')}
        </span>
        {isDrawer ? (
          <PresentationButton
            label={translate(
              'auto.components.bot.BotDrawerChrome.expand',
              'Expand BOT to fullscreen'
            )}
            onClick={() => setBotViewPresentation('fullscreen')}
          >
            <Maximize2 className="size-3.5" />
          </PresentationButton>
        ) : (
          <PresentationButton
            label={translate(
              'auto.components.bot.BotDrawerChrome.dock',
              'Dock BOT as side drawer'
            )}
            onClick={() => setBotViewPresentation('drawer')}
          >
            <PanelRight className="size-3.5" />
          </PresentationButton>
        )}
        <PresentationButton
          label={translate('auto.components.bot.BotDrawerChrome.hide', 'Hide BOT')}
          onClick={() => setBotViewPresentation('hidden')}
        >
          <X className="size-3.5" />
        </PresentationButton>
        <span className="min-w-0 flex-1" />
      </div>
    </>
  )
}
