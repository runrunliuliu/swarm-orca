/**
 * Evidence capture for #780: the BOT section and view in the paired web client.
 *
 * This spec is not a regression gate — it exists to produce the screenshot the
 * issue requires. The PNG lands at BOT_WEB_SCREENSHOT_PATH when set, otherwise
 * in the test's output dir.
 */

import { test, expect } from './helpers/orca-app'
import { launchHeadlessPairedRuntimeHost } from './helpers/headless-paired-runtime-host'
import { launchPairedWebClient } from './helpers/paired-electron-client'

test.skip(
  process.env.ORCA_E2E_WEB_CLIENT !== '1',
  'Run with ORCA_E2E_WEB_CLIENT=1 so the paired web client is built'
)

test('captures the BOT section and view in the paired web sidebar', async (
  { testRepoPath },
  testInfo
) => {
  test.setTimeout(240_000)
  const host = await launchHeadlessPairedRuntimeHost()
  let client: Awaited<ReturnType<typeof launchPairedWebClient>> | undefined
  try {
    await host.client.call('repo.add', { path: testRepoPath, kind: 'git' })
    // Why: the issue asks for an open host BOT session in the capture, not the
    // empty state — seed one plain terminal tab in the synthetic BOT workspace.
    await host.client.call('session.tabs.createTerminal', {
      worktree: 'id:__orca_bot__',
      activate: false,
      select: false,
      navigation: 'caller'
    })
    client = await launchPairedWebClient(host.app, host.offer)

    const botCard = client.page.locator('[data-bot-entry-card]')
    await expect(botCard).toBeVisible({ timeout: 60_000 })
    await botCard.click()
    // Why: let the remote BOT view hydrate its mirrored tab list and mount the
    // open session pane before capture.
    await expect(client.page.locator('[data-bot-pane-tab-id]').first()).toBeVisible({
      timeout: 60_000
    })
    await client.page.waitForTimeout(1_000)

    const screenshotPath =
      process.env.BOT_WEB_SCREENSHOT_PATH ?? testInfo.outputPath('paired-web-bot.png')
    await client.page.screenshot({ path: screenshotPath })
    console.log(`Paired web BOT screenshot: ${screenshotPath}`)
  } finally {
    await client?.dispose()
    await host.dispose()
  }
})
