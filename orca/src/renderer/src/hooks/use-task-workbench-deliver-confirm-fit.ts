import React from 'react'

const VIEWPORT_MARGIN = 8

/**
 * Keeps a `position: fixed` delivery-confirm panel inside the viewport.
 *
 * The hosts place the panel from a point they measured once, and the panel's
 * own size is not known to them — the agent/model rows and their hint lines
 * arrive asynchronously — so a low anchor can leave the footer (Cancel /
 * Start delivery) below the viewport, and a right-edge anchor closer than the
 * panel is wide pushes the panel's left edge off screen in a narrow window.
 * Re-measure on every size change and return pulled-in overrides, never pushed
 * out, until the panel fits. Returns `undefined` when the host's own placement
 * already fits (or when the panel is not fixed-positioned at all).
 */
export function useTaskWorkbenchDeliverConfirmFit(
  panelRef: React.RefObject<HTMLDivElement | null>,
  style: React.CSSProperties | undefined
): React.CSSProperties | undefined {
  const baseTop = typeof style?.top === 'number' ? style.top : null
  const baseLeft = typeof style?.left === 'number' ? style.left : null
  const baseRight = typeof style?.right === 'number' ? style.right : null
  const [override, setOverride] = React.useState<React.CSSProperties | undefined>(undefined)
  React.useLayoutEffect(() => {
    const panel = panelRef.current
    if (panel === null || (baseTop === null && baseLeft === null && baseRight === null)) {
      setOverride(undefined)
      return
    }
    const keepPanelVisible = (): void => {
      const next: React.CSSProperties = {}
      if (baseTop !== null) {
        const overflow = baseTop + panel.offsetHeight - (window.innerHeight - VIEWPORT_MARGIN)
        if (overflow > 0) {
          next.top = Math.max(VIEWPORT_MARGIN, baseTop - overflow)
        }
      }
      // Horizontal: the panel must keep VIEWPORT_MARGIN on both sides. `right`
      // hosts right-align to the anchor, so a too-small `right` value means the
      // left edge overflowed — shrink it until the left edge sits at the
      // margin. `left` hosts clamp symmetrically.
      const maxLeft = Math.max(
        VIEWPORT_MARGIN,
        window.innerWidth - panel.offsetWidth - VIEWPORT_MARGIN
      )
      if (baseRight !== null) {
        const right = Math.min(baseRight, maxLeft)
        if (right !== baseRight) {
          next.right = right
        }
      }
      if (baseLeft !== null) {
        const left = Math.min(Math.max(VIEWPORT_MARGIN, baseLeft), maxLeft)
        if (left !== baseLeft) {
          next.left = left
        }
      }
      setOverride(Object.keys(next).length === 0 ? undefined : next)
    }
    keepPanelVisible()
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(keepPanelVisible)
    observer?.observe(panel)
    window.addEventListener('resize', keepPanelVisible)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', keepPanelVisible)
    }
  }, [panelRef, baseTop, baseLeft, baseRight])
  return override
}
