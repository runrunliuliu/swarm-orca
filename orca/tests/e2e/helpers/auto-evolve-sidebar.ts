import type { Page } from '@stablyai/playwright-test'
import { expect } from './orca-app'

function centerButton(page: Page) {
  return page.getByTestId('sidebar-auto-evolve-attention').getByRole('button', { name: /Auto Evolve/ })
}

export async function openCenter(page: Page): Promise<void> {
  const center = centerButton(page)
  await center.click()
  await expect(center).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('[data-contextual-tour-target="sidebar-tasks"]')).not.toHaveAttribute(
    'aria-current', 'page'
  )
  await expect(page.getByTestId('auto-evolve-overview')).toBeVisible()
  await expect(page.getByTestId('auto-evolve-entry-bar')).toHaveCount(0)
}

export async function openTasks(page: Page): Promise<void> {
  const tasks = page.locator('[data-contextual-tour-target="sidebar-tasks"]')
  await tasks.click()
  await expect(tasks).toHaveAttribute('aria-current', 'page')
  await expect(centerButton(page)).not.toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('button', { name: 'Provider list', exact: true })).toBeVisible()
  await expect(page.getByTestId('auto-evolve-entry-bar')).toHaveCount(0)
  await expect(page.getByTestId('auto-evolve-center')).toHaveCount(0)
}
