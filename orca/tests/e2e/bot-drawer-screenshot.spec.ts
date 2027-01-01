/**
 * Evidence capture for #777: the BOT companion drawer in dark theme.
 *
 * This spec is not a regression gate — it exists to produce the Electron
 * screenshot the issue requires. The PNG lands at BOT_DRAWER_SCREENSHOT_PATH
 * when set, otherwise in the test's output dir.
 */

import { test, expect } from './helpers/orca-app'
import { waitForSessionReady } from './helpers/store'
import { attachRepoAndOpenTerminal } from './helpers/orca-restart'

test('captures the dark-theme BOT drawer beside the project view', async ({
  orcaPage,
  testRepoPath
}, testInfo) => {
  test.setTimeout(180_000)
  await waitForSessionReady(orcaPage)
  await attachRepoAndOpenTerminal(orcaPage, testRepoPath)

  await orcaPage.evaluate(async () => {
    const store = window.__store
    if (!store) {
      throw new Error('window.__store is not available')
    }
    await store.getState().updateSettings({ theme: 'dark' })
    store.getState().setBotViewPresentation('drawer')
  })

  const botSurface = orcaPage.locator('[data-bot-view-container]')
  await expect(botSurface).toBeVisible()
  // Why: let the drawer chrome, empty state, and terminal paint settle before capture.
  await orcaPage.waitForTimeout(750)

  const screenshotPath =
    process.env.BOT_DRAWER_SCREENSHOT_PATH ?? testInfo.outputPath('bot-drawer-dark.png')
  await orcaPage.screenshot({ path: screenshotPath })
  console.log(`BOT drawer screenshot: ${screenshotPath}`)
})
