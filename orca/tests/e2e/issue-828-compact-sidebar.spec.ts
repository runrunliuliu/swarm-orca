import { test, expect } from './helpers/orca-app'
import { mkdirSync } from 'node:fs'
import type { Page } from '@stablyai/playwright-test'
import { ensureTerminalVisible, waitForActiveWorktree, waitForSessionReady } from './helpers/store'

const SHOT_DIR = process.env.ORCA_SHOT_DIR ?? 'test-results/issue-828-compact-sidebar'

async function seedAgents(page: Page): Promise<void> {
  await page.evaluate(() => {
    const store = window.__store
    if (!store) {
      throw new Error('window.__store is not available')
    }
    const state = store.getState()
    state.setActiveView('terminal')
    state.setSidebarOpen(true)
    state.setGroupBy('repo')

    const target = Object.values(state.worktreesByRepo)
      .flat()
      .find((worktree) => !worktree.isArchived)
    if (!target) {
      throw new Error('sidebar screenshot needs at least one worktree')
    }

    // Why: reuse the live-PTY + layout seeding the smart-sort spec proved;
    // hidden-window tabs can exist before panes mount, so the maps are
    // written explicitly and agent statuses drive the same render path.
    const statuses = [
      { state: 'waiting', prompt: 'Needs approval', agentType: 'codex' },
      { state: 'working', prompt: 'Running task', agentType: 'claude' },
      { state: 'done', prompt: 'Finished task', agentType: 'gemini' }
    ]
    const now = Date.now()
    const paneKeys: string[] = []
    const ptyIdsByTabId: Record<string, string[]> = {}
    const layouts: Record<
      string,
      {
        root: { type: 'leaf'; leafId: string }
        activeLeafId: string
        expandedLeafId: null
        ptyIdsByLeafId: Record<string, string>
      }
    > = {}

    for (let index = 0; index < statuses.length; index++) {
      const before = store.getState().tabsByWorktree[target.id]?.length ?? 0
      store.getState().createTab(target.id)
      const tab = store.getState().tabsByWorktree[target.id]?.[before]
      if (!tab) {
        throw new Error(`sidebar screenshot failed to create tab ${index}`)
      }
      const leafId = crypto.randomUUID()
      const ptyId = `shot-pty-${index}-${now}`
      paneKeys.push(`${tab.id}:${leafId}`)
      ptyIdsByTabId[tab.id] = [ptyId]
      layouts[tab.id] = {
        root: { type: 'leaf', leafId },
        activeLeafId: leafId,
        expandedLeafId: null,
        ptyIdsByLeafId: { [leafId]: ptyId }
      }
    }

    store.setState((current) => ({
      ptyIdsByTabId: { ...current.ptyIdsByTabId, ...ptyIdsByTabId },
      terminalLayoutsByTabId: { ...current.terminalLayoutsByTabId, ...layouts }
    }))

    const actions = store.getState()
    statuses.forEach((status, index) => {
      actions.setAgentStatus(
        paneKeys[index],
        { state: status.state, prompt: status.prompt, agentType: status.agentType },
        status.agentType,
        { updatedAt: now, stateStartedAt: now - (index + 1) * 60_000 }
      )
    })
  })
}

test.describe('issue-828 compact sidebar screenshots', () => {
  test.beforeEach(async ({ orcaPage }) => {
    await waitForSessionReady(orcaPage)
    await waitForActiveWorktree(orcaPage)
    await ensureTerminalVisible(orcaPage)
  })

  test('captures the compact sidebar at 240/320/360 in light and dark', async ({ orcaPage }) => {
    test.setTimeout(180_000)
    mkdirSync(SHOT_DIR, { recursive: true })
    await seedAgents(orcaPage)

    const sidebar = orcaPage.locator('[data-worktree-sidebar]').first()
    await expect(sidebar).toBeVisible({ timeout: 15_000 })
    // Why: let the seeded statuses and groupBy settle into the virtualized rows.
    await orcaPage.waitForTimeout(1_500)

    for (const theme of ['light', 'dark'] as const) {
      await orcaPage.evaluate((value) => {
        void window.__store
          ?.getState()
          .updateSettingsOrThrow({ theme: value })
          .catch(() => {})
      }, theme)
      await expect(orcaPage.locator('html')).toHaveClass(
        theme === 'dark' ? /dark/ : /^((?!dark).)*$/,
        { timeout: 10_000 }
      )
      for (const width of [240, 320, 360]) {
        await orcaPage.evaluate((value) => {
          window.__store?.setState({ sidebarWidth: value })
        }, width)
        await orcaPage.waitForTimeout(400)
        await sidebar.screenshot({
          path: `${SHOT_DIR}/sidebar-${width}-${theme}.png`
        })
      }
    }
  })
})
