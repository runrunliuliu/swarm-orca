import React from 'react'

/**
 * Keeps a `position: fixed` delivery-confirm panel inside the viewport.
 *
 * The hosts place the panel from a point they measured once, and the panel's
 * own height is not known to them — the agent/model rows and their hint lines
 * arrive asynchronously — so a low anchor can leave the footer (Cancel /
 * Start delivery) below the viewport. Re-measure on every size change and
 * return a pulled-up `top`, never pushed down, until the panel fits. Returns
 * `undefined` when the host's own `top` already fits (or when the panel is not
 * fixed-positioned at all).
 */
export function useTaskWorkbenchDeliverConfirmFit(
  panelRef: React.RefObject<HTMLDivElement | null>,
  top: React.CSSProperties['top']
): number | undefined {
  const baseTop = typeof top === 'number' ? top : null
  const [override, setOverride] = React.useState<number | undefined>(undefined)
  React.useLayoutEffect(() => {
    const panel = panelRef.current
    if (panel === null || baseTop === null) {
      setOverride(undefined)
      return
    }
    const keepFooterVisible = (): void => {
      const overflow = baseTop + panel.offsetHeight - (window.innerHeight - 8)
      setOverride(overflow > 0 ? Math.max(8, baseTop - overflow) : undefined)
    }
    keepFooterVisible()
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(keepFooterVisible)
    observer?.observe(panel)
    window.addEventListener('resize', keepFooterVisible)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', keepFooterVisible)
    }
  }, [panelRef, baseTop])
  return override
}
