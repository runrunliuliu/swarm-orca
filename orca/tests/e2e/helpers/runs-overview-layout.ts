import type { ElectronApplication, Locator, Page } from '@stablyai/playwright-test'
import { expect } from './orca-app'

/**
 * Real-renderer geometry for the Runs detail pane (issue #202).
 *
 * jsdom has no layout, so nothing in `components/runs/*.test.tsx` can prove that the Overview's
 * activity rail moves below the members instead of painting on top of them. These helpers measure
 * the boxes the window actually produced, which is the only evidence that distinguishes the two.
 */

export type Box = { x: number; y: number; width: number; height: number }

export async function resizeWindowWidth(
  app: ElectronApplication,
  width: number,
  height = 900
): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, size) => {
      const window = BrowserWindow.getAllWindows()[0]
      if (!window) {
        throw new Error('No Electron window')
      }
      // Window minimums otherwise mask the narrow-pane state on some runners.
      window.setMinimumSize(0, 0)
      window.setSize(Math.round(size.width), size.height)
    },
    { width, height }
  )
}

/** Resize until the Overview's own box is about `target` CSS px wide; returns what was measured. */
export async function fitDetailPane(
  app: ElectronApplication,
  page: Page,
  target: number,
  height = 900
): Promise<number> {
  const overview = page.locator('[data-peer-overview]')
  const measured = (): Promise<number> =>
    overview.evaluate((node) => Math.round(node.getBoundingClientRect().width))
  const innerWidth = (): Promise<number> => page.evaluate(() => window.innerWidth)
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const width = await measured()
    if (Math.abs(width - target) <= 40) {
      return width
    }
    const current = await innerWidth()
    const next = Math.min(1900, Math.max(720, current + (target - width)))
    if (next === current) {
      // Already at a window bound; the pane cannot get closer to `target`.
      return width
    }
    await resizeWindowWidth(app, next, height)
    // `window.setSize` is applied asynchronously. Waiting for the viewport to change is what
    // makes the next measurement read the post-resize box; polling the box alone returns the old
    // value immediately and left this fixture passing only when a screenshot happened to settle it.
    await expect.poll(innerWidth, { timeout: 10_000 }).not.toBe(current)
  }
  return measured()
}

export async function measuredBox(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox()
  if (!box) {
    throw new Error('element has no box')
  }
  return box
}

/** Every cell keeps its content inside itself: no value painting over the neighbouring column. */
export async function countCellsOverflowing(page: Page): Promise<number> {
  return page
    .locator('[data-peer-trial-panel] dl > div')
    .evaluateAll((cells) => cells.filter((cell) => cell.scrollWidth > cell.clientWidth + 1).length)
}
