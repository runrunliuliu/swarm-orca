import React, { useCallback, useRef } from 'react'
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

export function BotDrawerResizeHandle({
  presentation
}: {
  presentation: BotViewMode
}): React.JSX.Element | null {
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

  if (presentation !== 'drawer') {
    return null
  }

  return (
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
  )
}
