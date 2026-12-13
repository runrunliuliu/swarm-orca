import type { CSSProperties } from 'react'

/** The confirmation panel's own box (440px wide) plus the viewport margin, and
 *  its designed height. Used only to keep the fixed-position panel on screen
 *  next to the right-click point; layout, never state. */
const DELIVER_PANEL_WIDTH = 448
const DELIVER_PANEL_HEIGHT = 380

/**
 * Where the confirmation opens: at the point the reader right-clicked, flipped
 * above it when the panel would otherwise run off the bottom edge.
 *
 * Why fixed positioning: the panel is hosted next to the dropdown, inside the
 * virtualized sidebar list, whose scroll container clips absolute children —
 * the same reason the workbench host places its panel fixed against the entry
 * (`TaskWorkbenchDelivery.tsx`).
 */
export function deliverConfirmPlacement(
  scope: HTMLElement | null,
  point: { x: number; y: number }
): CSSProperties | undefined {
  if (!scope) {
    return undefined
  }
  const bounds = scope.getBoundingClientRect()
  const anchorX = bounds.left + point.x
  const anchorY = bounds.top + point.y
  const maxLeft = Math.max(8, window.innerWidth - DELIVER_PANEL_WIDTH)
  const fitsBelow = anchorY + 4 + DELIVER_PANEL_HEIGHT <= window.innerHeight
  return {
    position: 'fixed',
    left: Math.max(8, Math.min(anchorX, maxLeft)),
    top: fitsBelow ? anchorY + 4 : Math.max(8, anchorY - DELIVER_PANEL_HEIGHT - 4)
  }
}

