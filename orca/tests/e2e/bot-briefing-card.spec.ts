/**
 * Evidence capture for #781: the deterministic BOT daily briefing.
 *
 * Not a regression gate — it produces the Electron screenshots the issue
 * requires: (1) the sidebar BOT entry's amber unread badge while the BOT
 * surface is hidden, and (2) the expanded BotBriefingCard on the BOT page.
 * The spec seeds two stale BOT tasks into the isolated home, forces a
 * briefing refresh through the real IPC path, and asserts the DOM before
 * each capture. PNGs land at BOT_BRIEFING_DOT_SCREENSHOT_PATH /
 * BOT_BRIEFING_SCREENSHOT_PATH when set, otherwise in the test's output dir.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test, expect } from './helpers/orca-app'
import { waitForSessionReady } from './helpers/store'

test('captures the BOT briefing unread dot and briefing card', async ({
  electronApp,
  orcaPage
}, testInfo) => {
  test.setTimeout(180_000)
  await waitForSessionReady(orcaPage)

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
  // Both seeded tasks are stale-paused so each renders its own briefing row;
  // an active task would only be counted in the section summary.
  seed('20250601-fix-login-redirect-a1b2', 'Fix login redirect loop', 'paused', now - 8 * day)
  seed('20250602-stale-docs-pass-c3d4', 'Stale docs pass', 'paused', now - 9 * day)

  // Issue #781 acceptance requires dark-theme captures.
  await orcaPage.evaluate(async () => {
    await window.__store?.getState().updateSettings({ theme: 'dark' })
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
  await orcaPage
    .locator('[data-bot-entry-card]')
    .screenshot({ path: dotScreenshotPath })
  console.log(`BOT briefing unread-dot screenshot: ${dotScreenshotPath}`)

  await orcaPage.evaluate(() => {
    window.__store?.getState().openBotPage()
  })

  const card = orcaPage.locator('[data-bot-briefing-card]')
  await expect(card).toBeVisible()
  await expect(card).toContainText('Auto Evolve')
  await expect(card).toContainText('Worktrees')
  await expect(card).toContainText('Quota Routing')
  await expect(card).toContainText('BOT Tasks')
  await expect(card).toContainText('2 paused')
  await expect(card).toContainText('Fix login redirect loop')
  await expect(card).toContainText('Stale docs pass')
  // Why: viewing the card is the read receipt — the badge must clear now.
  await expect(unreadAlert).toHaveCount(0)
  // Why: let section rows and hover affordances settle before capture.
  await orcaPage.waitForTimeout(500)

  const screenshotPath =
    process.env.BOT_BRIEFING_SCREENSHOT_PATH ?? testInfo.outputPath('bot-briefing-card.png')
  await orcaPage.screenshot({ path: screenshotPath })
  console.log(`BOT briefing screenshot: ${screenshotPath}`)
})
