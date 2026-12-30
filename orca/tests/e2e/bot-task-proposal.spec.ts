// BOT v1.2 (#640): the header Tasks pill and the inline proposal card are one
// loop — a `bot-proposal` fence in the assistant transcript renders as a card,
// its buttons drive the real botContext IPC, and the pill flips live off the
// `bot-context:changed` broadcast. Screenshot evidence lands next to the run.

import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page } from '@stablyai/playwright-test'
import { test, expect } from './helpers/orca-app'
import { ensureTerminalVisible, waitForSessionReady } from './helpers/store'
import {
  configureGoldenStubAgent,
  getGoldenStubAgentLaunchEnv
} from './helpers/golden-stub-agent'

const BOT_WORKTREE = '__orca_bot__'
const SHOT_DIR = path.join(
  process.env.ORCA_BOT_SHOT_DIR ?? path.join(os.tmpdir(), 'orca-bot-proposal-shots')
)

test.use({ launchEnv: getGoldenStubAgentLaunchEnv() })

function claudeTranscriptRow(sessionId: string, index: number, text: string): string {
  return `${JSON.stringify({
    sessionId,
    uuid: `${sessionId}-${index}`,
    timestamp: new Date(Date.now() - (40 - index) * 1000).toISOString(),
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] }
  })}\n`
}

function userTranscriptRow(sessionId: string, index: number, text: string): string {
  return `${JSON.stringify({
    sessionId,
    uuid: `${sessionId}-${index}`,
    timestamp: new Date(Date.now() - (40 - index) * 1000).toISOString(),
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] }
  })}\n`
}

async function openBotPage(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__store?.getState().openBotPage()
  })
  await expect(page.locator('[data-bot-view-container]')).toBeVisible({ timeout: 15_000 })
}

async function createBotTab(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'New BOT session' }).first().click({ force: true })
  let tabId: string | null = null
  await expect
    .poll(
      async () =>
        page.evaluate((worktree) => {
          const tabs = window.__store?.getState().tabsByWorktree?.[worktree] ?? []
          return tabs.length > 0 ? (tabs.at(-1)?.id ?? null) : null
        }, BOT_WORKTREE),
      { timeout: 30_000, message: 'BOT tab was not created' }
    )
    .not.toBeNull()
  tabId = await page.evaluate((worktree) => {
    const tabs = window.__store?.getState().tabsByWorktree?.[worktree] ?? []
    return tabs.at(-1)?.id ?? null
  }, BOT_WORKTREE)
  return tabId!
}

async function botPaneKey(page: Page, tabId: string): Promise<string> {
  let paneKey: string | null = null
  await expect
    .poll(
      async () => {
        paneKey = await page.evaluate((id) => {
          const manager = window.__paneManagers?.get(id)
          const pane = manager?.getActivePane?.() ?? manager?.getPanes?.()[0]
          const leafId = pane?.leafId
          return leafId ? `${id}:${leafId}` : null
        }, tabId)
        return paneKey
      },
      { timeout: 30_000, message: 'BOT pane never routed a leaf' }
    )
    .not.toBeNull()
  return paneKey!
}

async function seedClaudeSession(
  page: Page,
  args: { paneKey: string; sessionId: string; transcriptPath: string }
): Promise<void> {
  await page.evaluate(
    ({ paneKey, sessionId, transcriptPath }) => {
      window.__store
        ?.getState()
        .setAgentStatus(
          paneKey,
          { state: 'done', prompt: 'e2e bot proposal', agentType: 'claude' },
          'Claude',
          undefined,
          { worktreeId: '__orca_bot__' },
          { providerSession: { key: 'session_id', id: sessionId, transcriptPath } }
        )
    },
    args
  )
}

async function toggleBotTabToChat(page: Page, tabId: string): Promise<void> {
  await page.evaluate(
    ({ tabId, worktree }) => {
      const store = window.__store
      const state = store?.getState()
      const unifiedTab = (state?.unifiedTabsByWorktree?.[worktree] ?? []).find(
        (tab) => tab.contentType === 'terminal' && tab.entityId === tabId
      )
      if (!unifiedTab) {
        throw new Error(`No unified terminal tab for BOT tab ${tabId}`)
      }
      state!.toggleTabViewMode(unifiedTab.id)
    },
    { tabId, worktree: BOT_WORKTREE }
  )
  await expect(page.locator('[data-native-chat-root="true"]')).toBeVisible({
    timeout: 30_000
  })
}

async function botTabCount(page: Page): Promise<number> {
  return page.evaluate(
    (worktree) => (window.__store?.getState().tabsByWorktree?.[worktree] ?? []).length,
    BOT_WORKTREE
  )
}

async function shot(page: Page, name: string): Promise<void> {
  const { mkdirSync } = await import('node:fs')
  mkdirSync(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SHOT_DIR, name), animations: 'disabled' })
  console.log(`[bot-proposal] screenshot ${path.join(SHOT_DIR, name)}`)
}

test('BOT proposal card saves a task and the pill flips live', async ({ orcaPage }) => {
  test.setTimeout(240_000)
  await waitForSessionReady(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await configureGoldenStubAgent(orcaPage)
  await orcaPage.evaluate(async () => {
    await window.__store?.getState().updateSettingsOrThrow({ theme: 'dark' })
  })
  const enableChat = async () => {
    await orcaPage.evaluate(async () => {
      const next = await window.api.settings.set({ experimentalNativeChat: true })
      window.__store?.setState({ settings: next })
    })
  }

  await openBotPage(orcaPage)
  const tabId = await createBotTab(orcaPage)
  const paneKey = await botPaneKey(orcaPage, tabId)

  const sessionId = `e2e-bot-proposal-${randomUUID()}`
  const scratchDir = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-bot-proposal-'))
  const transcriptPath = path.join(scratchDir, `${sessionId}.jsonl`)
  writeFileSync(
    transcriptPath,
    userTranscriptRow(sessionId, 0, 'We spent a few rounds designing the OIDC migration.') +
      claudeTranscriptRow(
        sessionId,
        1,
        'Here is the migration plan we converged on.\n\n' +
          '```bot-proposal\n{"kind":"save-task","title":"OIDC migration plan","goal":"Unify login on OIDC"}\n```'
      )
  )
  await enableChat()
  await seedClaudeSession(orcaPage, { paneKey, sessionId, transcriptPath })
  await toggleBotTabToChat(orcaPage, tabId)

  // Scenario 1: unbound pill + save-task card.
  const pill = orcaPage.locator('button', { hasText: 'Tasks' }).first()
  await expect(pill).toContainText('Unbound', { timeout: 15_000 })
  const card = orcaPage.locator('[data-bot-proposal-card="save-task"]')
  await expect(card).toBeVisible({ timeout: 30_000 })
  await expect(card).toContainText('Task suggestion')
  await expect(card).toContainText('OIDC migration plan')
  await shot(orcaPage, '01-unbound-save-card.png')

  await card.getByRole('button', { name: 'Save as task' }).click()
  await expect(card).toHaveCount(0)
  await expect(orcaPage.getByText('Saved as task')).toBeVisible({ timeout: 15_000 })
  // The broadcast flips the pill without waiting for the 5s poll.
  await expect(pill).toContainText('OIDC migration plan', { timeout: 15_000 })
  await shot(orcaPage, '02-bound-pill-after-save.png')

  // Scenario 2: bound tab + unrelated topic → new-tab card.
  writeFileSync(
    transcriptPath,
    userTranscriptRow(sessionId, 0, 'We spent a few rounds designing the OIDC migration.') +
      claudeTranscriptRow(
        sessionId,
        1,
        'Plan attached above.\n\n' +
          '```bot-proposal\n{"kind":"save-task","title":"OIDC migration plan","goal":"Unify login on OIDC"}\n```'
      ) +
      userTranscriptRow(sessionId, 2, 'Unrelated: draft the Q3 pricing FAQ.') +
      claudeTranscriptRow(
        sessionId,
        3,
        'Here is a first pass at the FAQ.\n\n' +
          '```bot-proposal\n{"kind":"new-tab","topic":"Q3 pricing FAQ","boundTask":"OIDC migration plan"}\n```'
      )
  )
  const tabCard = orcaPage.locator('[data-bot-proposal-card="new-tab"]')
  await expect(tabCard).toBeVisible({ timeout: 30_000 })
  await expect(tabCard).toContainText('Avoid cross-talk')
  await expect(tabCard).toContainText('OIDC migration plan')
  await shot(orcaPage, '03-bound-new-tab-card.png')

  // The original binding is untouched: the pill still shows the OIDC task.
  await expect(pill).toContainText('OIDC migration plan')

  const tabCountBefore = await botTabCount(orcaPage)
  await tabCard.getByRole('button', { name: 'Open clean tab' }).click()
  // Opening the clean tab activates it, so the header pill now describes the
  // fresh unbound tab — the DOM proof that a clean tab took over.
  await expect
    .poll(async () => botTabCount(orcaPage), { timeout: 30_000 })
    .toBeGreaterThan(tabCountBefore)
  await expect(pill).toContainText('Unbound', { timeout: 15_000 })
  await shot(orcaPage, '04-after-open-clean-tab.png')
})
