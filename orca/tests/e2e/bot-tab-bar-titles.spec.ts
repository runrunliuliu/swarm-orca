// E2E for #772: BOT tab-bar agent picker + dynamic tab titles.
// ORCA_BOT_SHOT_DIR optionally redirects the evidence screenshots.

import path from 'node:path'
import os from 'node:os'
import type { Page } from '@stablyai/playwright-test'
import { test, expect } from './helpers/orca-app'
import { ensureTerminalVisible, waitForSessionReady } from './helpers/store'
import { configureGoldenStubAgent, getGoldenStubAgentLaunchEnv } from './helpers/golden-stub-agent'

const BOT_WORKTREE = '__orca_bot__'
const SHOT_DIR =
  process.env.ORCA_BOT_SHOT_DIR ?? path.join(os.tmpdir(), 'orca-bot-tabbar-772-shots')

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

async function botTabIds(page: Page): Promise<string[]> {
  return page.evaluate((worktree) => {
    const tabs = window.__store?.getState().tabsByWorktree?.[worktree] ?? []
    return tabs.map((tab) => tab.id)
  }, BOT_WORKTREE)
}

async function waitForTabCount(page: Page, count: number): Promise<string[]> {
  await expect
    .poll(async () => (await botTabIds(page)).length, {
      timeout: 60_000,
      message: `expected ${count} BOT tabs`
    })
    .toBe(count)
  return botTabIds(page)
}

async function pickBotAgent(page: Page, name: RegExp): Promise<void> {
  const trigger = page.getByRole('button', { name: 'New BOT session' }).first()
  const menu = page.locator('[role="menu"]')
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await trigger.click({ force: true })
    try {
      await expect(menu).toBeVisible({ timeout: 5_000 })
      break
    } catch {
      if (attempt === 2) {
        const diag = await page.evaluate(() => {
          const el = document.activeElement
          return {
            active: el ? `${el.tagName} ${el.getAttribute('aria-label') ?? el.className}` : 'none',
            menus: document.querySelectorAll('[role="menu"]').length,
            poppers: document.querySelectorAll('[data-radix-popper-content-wrapper]').length
          }
        })
        console.log('BOT menu diagnostics:', JSON.stringify(diag))
        throw new Error('BOT agent menu did not open')
      }
      await page.keyboard.press('Escape')
      await page.waitForTimeout(500)
    }
  }
  const item = menu.getByRole('menuitem', { name }).first()
  try {
    await expect(item).toBeVisible({ timeout: 20_000 })
  } catch (error) {
    console.log('BOT menu contents:', await menu.innerText().catch(() => '<unreadable>'))
    throw error
  }
  await item.click({ force: true })
}

test('BOT tab bar agent picker and dynamic tab titles', async ({ orcaPage }) => {
  test.setTimeout(300_000)
  await waitForSessionReady(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await configureGoldenStubAgent(orcaPage)
  await openBotPage(orcaPage)

  // Tab 1 arrives via the auto-create routed launch.
  const [firstTabId] = await waitForTabCount(orcaPage, 1)

  // Tab 2 via the picker (Claude stub), tab 3 via picker (Codex stub).
  await pickBotAgent(orcaPage, /^Claude(?:\s|$)/i)
  await waitForTabCount(orcaPage, 2)
  await pickBotAgent(orcaPage, /^Codex(?:\s|$)/i)
  const tabIds = await waitForTabCount(orcaPage, 3)
  const [, vaultTabId, customTabId] = tabIds

  // Title sources: bound BotTask title, AiVault thread title, manual rename.
  await orcaPage.evaluate(async (tabId) => {
    await window.api.app.botContext(tabId, {
      kind: 'create',
      title: 'OIDC 迁移计划',
      goal: 'Unify login on OIDC'
    })
  }, firstTabId)
  await orcaPage.evaluate(
    ({ tabId, worktree }) => {
      window.__store!.setState((state) => ({
        tabsByWorktree: {
          ...state.tabsByWorktree,
          [worktree]: (state.tabsByWorktree[worktree] ?? []).map((tab) =>
            tab.id === tabId
              ? {
                  ...tab,
                  aiVaultTitle: {
                    agent: 'claude',
                    sessionId: 'e2e-thread-772',
                    title: 'Thread: 修复登录重定向循环'
                  }
                }
              : tab
          )
        }
      }))
    },
    { tabId: vaultTabId, worktree: BOT_WORKTREE }
  )
  await orcaPage.evaluate(
    ({ tabId }) => {
      const state = window.__store!.getState()
      state.setTabCustomTitle(tabId, '自定义：发布检查')
    },
    { tabId: customTabId }
  )

  const tabBar = orcaPage.locator('[data-bot-tab-bar]')
  await expect(tabBar).toContainText('OIDC 迁移计划', { timeout: 15_000 })
  await expect(tabBar).toContainText('Thread: 修复登录重定向循环')
  await expect(tabBar).toContainText('自定义：发布检查')
  await tabBar.screenshot({ path: path.join(SHOT_DIR, 'bot-tab-bar-titles.png') })

  // The "+" picker: detected stub agents with quota annotations when routed.
  await orcaPage.getByRole('button', { name: 'New BOT session' }).first().click({ force: true })
  const menu = orcaPage.locator('[role="menu"]')
  await expect(menu).toBeVisible({ timeout: 10_000 })
  await expect(menu.getByRole('menuitem', { name: /^Claude(?:\s|$)/i }).first()).toBeVisible({
    timeout: 15_000
  })
  await orcaPage.screenshot({
    path: path.join(SHOT_DIR, 'bot-new-tab-menu.png')
  })
  await orcaPage.keyboard.press('Escape')
})
