/**
 * Evidence capture for #870: the merged BOT top bar and briefing capsule.
 *
 * Produces the Electron screenshots the issue requires: (1) fullscreen BOT with
 * the two chrome rows plus the briefing popover expanded, and (2) the docked
 * drawer at narrow width with the right-side controls clear of RightSidebarToggle.
 * It also keeps the #781 unread-dot/read-receipt contract: the sidebar badge is
 * captured while BOT is hidden, then the popover auto-open clears it on view.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Page } from '@stablyai/playwright-test'
import { test, expect } from './helpers/orca-app'
import { ensureTerminalVisible, waitForSessionReady } from './helpers/store'
import {
  configureGoldenStubAgent,
  getGoldenStubAgentLaunchEnv
} from './helpers/golden-stub-agent'

const BOT_WORKTREE = '__orca_bot__'

test.use({
  launchEnv: {
    ...getGoldenStubAgentLaunchEnv(),
    ORCA_E2E_STUB_PROCESS_TITLE: 'codex'
  }
})

async function openBotPage(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__store?.getState().openBotPage()
  })
  await expect(page.locator('[data-bot-view-container]')).toBeVisible({ timeout: 15_000 })
}

async function botTabCount(page: Page): Promise<number> {
  return page.evaluate(
    (worktree) => (window.__store?.getState().tabsByWorktree?.[worktree] ?? []).length,
    BOT_WORKTREE
  )
}

async function createBotTab(page: Page): Promise<void> {
  const trigger = page.getByRole('button', { name: 'New BOT session' }).first()
  const menu = page.locator('[role="menu"]')
  await trigger.click({ force: true })
  await expect(menu).toBeVisible({ timeout: 10_000 })
  const launchOption = menu.getByRole('menuitem', { name: /^Codex(?:\s|$)/i }).first()
  await expect(launchOption).toBeVisible({ timeout: 20_000 })
  await launchOption.click({ force: true })
  await expect
    .poll(() => botTabCount(page), { timeout: 60_000, message: 'BOT tab was not created' })
    .toBeGreaterThan(0)
  await expect(page.locator('[data-bot-header-bar]')).toBeVisible({ timeout: 30_000 })
}

async function capture(page: Page, filePath: string): Promise<void> {
  mkdirSync(path.dirname(filePath), { recursive: true })
  await page.screenshot({ path: filePath, animations: 'disabled' })
  console.log(`BOT top-bar screenshot: ${filePath}`)
}

test('captures the merged BOT top bar, briefing popover, and drawer clearance', async ({
  electronApp,
  orcaPage
}, testInfo) => {
  test.setTimeout(300_000)
  await waitForSessionReady(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await configureGoldenStubAgent(orcaPage)

  // Seed BOT tasks under the isolated home's .orca/bot so the bot-tasks
  // section has real rows; the briefing service reads them read-only.
  const home = await electronApp.evaluate(({ app }) => app.getPath('home'))
  const tasksDir = path.join(home, '.orca', 'bot', 'tasks')
  const seed = (
    taskId: string,
    title: string,
    status: 'active' | 'paused',
    updatedAt: number
  ): void => {
    const dir = path.join(tasksDir, taskId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, 'task.json'),
      JSON.stringify({
        taskId,
        title,
        status,
        updatedAt,
        linkedRepos: [],
        linkedIssues: [],
        linkedWorktrees: []
      })
    )
  }
  const day = 24 * 60 * 60 * 1000
  const now = Date.now()
  seed('20250601-fix-login-redirect-a1b2', 'Fix login redirect loop', 'paused', now - 8 * day)
  seed('20250602-stale-docs-pass-c3d4', 'Stale docs pass', 'paused', now - 9 * day)

  await orcaPage.evaluate(async () => {
    await window.__store?.getState().updateSettings({ theme: 'dark', uiLanguage: 'en' })
  })

  // Refresh while the BOT surface is hidden: the changed broadcast must
  // surface as the sidebar unread badge, not an immediate read receipt.
  await orcaPage.evaluate(async () => {
    const briefing = await window.api?.app?.refreshBotBriefing?.()
    if (!briefing) {
      throw new Error('refreshBotBriefing returned no briefing')
    }
  })

  const unreadAlert = orcaPage.locator(
    '[data-bot-entry-card] [data-bot-status-slot] [data-bot-unread-alert]'
  )
  await expect(unreadAlert).toHaveCount(1)
  const dotScreenshotPath =
    process.env.BOT_BRIEFING_DOT_SCREENSHOT_PATH ??
    testInfo.outputPath('bot-briefing-unread-dot.png')
  mkdirSync(path.dirname(dotScreenshotPath), { recursive: true })
  await orcaPage
    .locator('[data-bot-entry-card]')
    .screenshot({ path: dotScreenshotPath })
  console.log(`BOT briefing unread-dot screenshot: ${dotScreenshotPath}`)

  await openBotPage(orcaPage)

  // The unread briefing auto-opens the capsule popover; mounting the card is
  // the read receipt, so the sidebar badge clears without a separate click.
  const card = orcaPage.locator('[data-bot-briefing-card]')
  await expect(card).toBeVisible({ timeout: 15_000 })
  await expect(card).toContainText('Auto Evolve')
  await expect(card).toContainText('Worktrees')
  await expect(card).toContainText('Quota Routing')
  await expect(card).toContainText('BOT Tasks')
  await expect(card).toContainText('2 paused')
  await expect(card).toContainText('Fix login redirect loop')
  await expect(card).toContainText('Stale docs pass')
  await expect(unreadAlert).toHaveCount(0)

  const capsule = orcaPage.locator('button[aria-label="Daily briefing"]')
  await capsule.click()
  await expect(card).toHaveCount(0)

  await createBotTab(orcaPage)

  const tabBar = orcaPage.locator('[data-bot-tab-bar]')
  const headerBar = orcaPage.locator('[data-bot-header-bar]')
  await expect(tabBar).toBeVisible()
  await expect(headerBar).toBeVisible()
  const tabBarBox = await tabBar.boundingBox()
  const headerBarBox = await headerBar.boundingBox()
  expect(tabBarBox).not.toBeNull()
  expect(headerBarBox).not.toBeNull()
  expect(tabBarBox!.height).toBeLessThanOrEqual(40)
  expect(headerBarBox!.height).toBeLessThanOrEqual(40)
  expect(tabBarBox!.y + tabBarBox!.height).toBeLessThanOrEqual(headerBarBox!.y + 1)
  await expect(card).toHaveCount(0)

  const fullscreenShot =
    process.env.BOT_TOPBAR_FULLSCREEN_SCREENSHOT_PATH ??
    testInfo.outputPath('bot-topbar-fullscreen.png')
  await capture(orcaPage, fullscreenShot)

  await capsule.click()
  await expect(card).toBeVisible({ timeout: 15_000 })
  await expect(card).toContainText('BOT Tasks')
  const popoverShot =
    process.env.BOT_TOPBAR_POPOVER_SCREENSHOT_PATH ??
    testInfo.outputPath('bot-topbar-briefing-popover.png')
  await capture(orcaPage, popoverShot)
  await capsule.click()
  await expect(card).toHaveCount(0)

  await orcaPage.evaluate(() => {
    const state = window.__store?.getState()
    state?.setRightSidebarOpen(false)
    state?.setBotDrawerWidth(360)
    state?.setBotViewPresentation('drawer')
  })

  const drawer = orcaPage.locator('[data-bot-view-container]')
  await expect(drawer).toBeVisible({ timeout: 15_000 })
  await expect(drawer.locator('[role="separator"]')).toBeVisible()
  await expect(drawer.locator('[data-bot-tab-bar]')).toBeVisible()
  await expect(drawer.locator('[data-bot-header-bar]')).toBeVisible()

  const hideBot = drawer.locator('button[aria-label="Hide BOT"]')
  const rightSidebarToggle = orcaPage.getByRole('button', { name: 'Toggle right sidebar' })
  await expect(rightSidebarToggle).toBeVisible()
  const hideBox = await hideBot.boundingBox()
  const toggleBox = await rightSidebarToggle.boundingBox()
  expect(hideBox).not.toBeNull()
  expect(toggleBox).not.toBeNull()
  expect(hideBox!.x + hideBox!.width).toBeLessThanOrEqual(toggleBox!.x + 2)

  const drawerShot =
    process.env.BOT_TOPBAR_DRAWER_SCREENSHOT_PATH ??
    testInfo.outputPath('bot-topbar-drawer.png')
  await capture(orcaPage, drawerShot)
})
