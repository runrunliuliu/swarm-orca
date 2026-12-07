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
  let width = await measured()
  for (let attempt = 0; attempt < 8 && Math.abs(width - target) > 40; attempt += 1) {
    const innerWidth: number = await page.evaluate(() => window.innerWidth)
    await resizeWindowWidth(
      app,
      Math.min(1900, Math.max(720, innerWidth + (target - width))),
      height
    )
    await expect.poll(measured, { timeout: 10_000 }).toBeGreaterThan(0)
    width = await measured()
  }
  return width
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
