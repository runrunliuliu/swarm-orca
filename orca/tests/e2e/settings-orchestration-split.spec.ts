import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { Page } from '@stablyai/playwright-test'
import { test, expect } from './helpers/orca-app'
import { waitForSessionReady } from './helpers/store'

/**
 * Settings → Agent Orchestration / Swarm Coordinator / Peer Swarm (issue #209).
 *
 * One Orchestration entry used to carry three unrelated authorization sources. These specs are the
 * rendered check the issue asks for: sidebar order, which page owns which content, the collapsed
 * defaults, and that the compact layout keeps the controls reachable.
 *
 * Screenshots are evidence, not a verdict: every claim below is asserted on the DOM first.
 */

const EVIDENCE_DIR = path.join(process.cwd(), 'test-results', 'issue-209')

const SIDEBAR_TITLES = ['Agent Orchestration', 'Swarm Coordinator', 'Peer Swarm'] as const

const STRUCTURED_TERMS = {
  version: 1,
  budget: { mode: 'usd', usd: 40 },
  deadline: '2026-12-31',
  attemptsPerTask: 3,
  writableRoots: { devWorktree: '', evidenceArchive: '/srv/evidence', ledger: '', extra: [] },
  permissions: {
    deliver: 'allow',
    openPullRequest: 'unset',
    merge: 'unset',
    mergeTargetBranch: '',
    publishControlPlane: 'unset',
    switchControlPlanePointer: 'unset',
    restartService: 'unset',
    startIsolatedDevRuntime: 'unset',
    productionRuntimeContrast: 'unset'
  },
  supplement: ''
}

async function openSettings(
  page: Page,
  settingsPatch: Record<string, unknown> = {},
  uiLanguage: 'en' | 'zh' = 'en'
): Promise<void> {
  await waitForSessionReady(page)
  await page.evaluate(
    async ({ patch, language }) => {
      const store = window.__store
      if (!store) {
        throw new Error('window.__store is not available')
      }
      // Why explicit: the host locale would be 'system', and these assertions name copy.
      await store.getState().updateSettings({ uiLanguage: language, ...patch })
      store.getState().openSettingsPage()
    },
    { patch: settingsPatch, language: uiLanguage }
  )
  const searchPlaceholder = uiLanguage === 'zh' ? '搜索设置' : 'Search settings'
  await expect(page.getByPlaceholder(searchPlaceholder)).toBeVisible({ timeout: 15_000 })
}

async function sidebarTitles(page: Page): Promise<string[]> {
  return page.locator('aside').first().locator('button').allInnerTexts()
}

async function selectSection(page: Page, title: string): Promise<void> {
  const entry = page.getByRole('button', { name: title, exact: true })
  await entry.click()
  await expect(entry).toHaveAttribute('aria-current', 'page')
}

async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await page.screenshot({ path: path.join(EVIDENCE_DIR, `${name}.png`), animations: 'disabled' })
}

test.describe('Settings split: Agent Orchestration, Swarm Coordinator, Peer Swarm', () => {
  test('each entry opens its own page and the disclosures start collapsed', async ({
    orcaPage
  }) => {
    await openSettings(orcaPage, {
      swarmLaunchTermsStructured: STRUCTURED_TERMS,
      swarmLaunchTerms: '',
      peerLaunchProfile: ''
    })

    // 1. Sidebar order: the three entries stay adjacent, in the designed order.
    const titles = await sidebarTitles(orcaPage)
    for (const title of SIDEBAR_TITLES) {
      expect(titles).toContain(title)
    }
    const positions = SIDEBAR_TITLES.map((title) => titles.indexOf(title))
    expect(positions).toEqual([positions[0], positions[0] + 1, positions[0] + 2])
    // The legacy entry is what a deep link still opens.
    expect(titles).not.toContain('Orchestration')

    // 2. Agent Orchestration: skill install + nested worker depth + examples, and nothing else.
    await selectSection(orcaPage, 'Agent Orchestration')
    await expect(
      orcaPage.getByRole('heading', { name: 'Agent Orchestration', exact: true })
    ).toBeVisible()
    await expect(orcaPage.getByText('Orchestration skill', { exact: true })).toBeVisible()
    await expect(orcaPage.getByText('Nested worker depth', { exact: true })).toBeVisible()
    await expect(orcaPage.getByText('How to use it')).toBeVisible()
    await expect(orcaPage.getByText('Swarm Coordinator launch terms')).toHaveCount(0)
    await expect(orcaPage.getByText('Execution host configuration (read-only)')).toHaveCount(0)
    await shot(orcaPage, '01-scenario-agent-orchestration')

    // 3. Swarm Coordinator: the launch-authorization form, with the preview collapsed.
    await selectSection(orcaPage, 'Swarm Coordinator')
    await expect(
      orcaPage.getByRole('heading', { name: 'Swarm Coordinator', exact: true })
    ).toBeVisible()
    await expect(orcaPage.getByLabel('Attempts per Task')).toHaveValue('3')
    const previewToggle = orcaPage.getByRole('button', { name: /Text the brief will carry/ })
    await expect(previewToggle).toBeVisible()
    await expect(orcaPage.locator('[data-swarm-launch-terms-preview]')).toHaveCount(0)
    await previewToggle.scrollIntoViewIfNeeded()
    await shot(orcaPage, '02-scenario-swarm-coordinator-collapsed')

    // The preview reflects the saved form once opened.
    await previewToggle.click()
    await expect(orcaPage.locator('[data-swarm-launch-terms-preview]')).toContainText('USD 40.00')
    await shot(orcaPage, '03-scenario-swarm-coordinator-expanded')

    // 4. Peer Swarm: host policy visible, old document collapsed behind an explicit import.
    await selectSection(orcaPage, 'Peer Swarm')
    await expect(orcaPage.getByRole('heading', { name: 'Peer Swarm', exact: true })).toBeVisible()
    await expect(orcaPage.locator('[data-peer-host-policy]')).toBeVisible()
    await expect(orcaPage.getByRole('button', { name: 'Check again', exact: true })).toBeVisible()
    const legacyToggle = orcaPage.getByRole('button', { name: /Import an old Peer trial document/ })
    await expect(legacyToggle).toBeVisible()
    await expect(orcaPage.getByLabel('Legacy Peer launch profile (import only)')).toHaveCount(0)
    await shot(orcaPage, '04-scenario-peer-swarm-collapsed')

    await legacyToggle.click()
    await expect(orcaPage.getByLabel('Legacy Peer launch profile (import only)')).toBeVisible()
    await expect(orcaPage.getByRole('button', { name: /Import as a task draft/ })).toBeVisible()
    await shot(orcaPage, '05-scenario-peer-swarm-expanded')
  })

  test('settings search routes a moved row to the page that now owns it', async ({ orcaPage }) => {
    await openSettings(orcaPage, { swarmLaunchTermsStructured: STRUCTURED_TERMS })

    const search = orcaPage.getByPlaceholder('Search settings')

    // The launch terms left Agent Orchestration; a hit must open Swarm Coordinator.
    await search.fill('launch terms')
    await expect(
      orcaPage.getByRole('heading', { name: 'Swarm Coordinator', exact: true })
    ).toBeVisible()
    await expect(orcaPage.getByLabel('Attempts per Task')).toBeVisible()
    await shot(orcaPage, '09-scenario-search-routes-to-coordinator')

    // The Peer host policy is its own page now, so 'host policy' must not land on Orchestration.
    await search.fill('execution host policy')
    await expect(orcaPage.getByRole('heading', { name: 'Peer Swarm', exact: true })).toBeVisible()
    await expect(orcaPage.locator('[data-peer-host-policy]')).toBeVisible()
    await shot(orcaPage, '10-scenario-search-routes-to-peer-swarm')
  })

  test('the three entries keep their Chinese and Latin names in zh', async ({ orcaPage }) => {
    await openSettings(orcaPage, { swarmLaunchTermsStructured: STRUCTURED_TERMS }, 'zh')

    const titles = await sidebarTitles(orcaPage)
    expect(titles).toContain('智能体编排')
    expect(titles).toContain('Swarm Coordinator')
    expect(titles).toContain('Peer Swarm')
    // Why: the two feature names stay Latin on purpose — the sketch, the New Workspace picker and the
    // swarm/ design docs all use them, so translating only Settings would give one feature two names.
    // The copy around them is translated where zh has it; the launch-terms form itself is still English
    // in zh (a pre-existing catalog gap, not something this split introduced), which is why its
    // disclosure is found by its English label below.
    expect(titles).not.toContain('Agent Orchestration')

    await selectSection(orcaPage, '智能体编排')
    await expect(orcaPage.getByRole('heading', { name: '智能体编排', exact: true })).toBeVisible()
    await shot(orcaPage, '11-scenario-zh-agent-orchestration')

    await selectSection(orcaPage, 'Swarm Coordinator')
    await expect(orcaPage.getByText('设置受监督 Swarm 所携带的启动授权。')).toBeVisible()
    const previewToggle = orcaPage.getByRole('button', { name: /Text the brief will carry/ })
    await expect(previewToggle).toBeVisible()
    await previewToggle.click()
    await expect(orcaPage.locator('[data-swarm-launch-terms-preview]')).toContainText('USD 40.00')
    await shot(orcaPage, '12-scenario-zh-swarm-coordinator')

    await selectSection(orcaPage, 'Peer Swarm')
    await expect(orcaPage.getByText('执行主机配置（只读）')).toBeVisible()
    await expect(orcaPage.getByRole('button', { name: '重新检查', exact: true })).toBeVisible()
    await orcaPage.getByRole('button', { name: /导入旧 Peer 试验文档/ }).click()
    await expect(orcaPage.getByLabel('Peer 试验启动配置')).toBeVisible()
    await shot(orcaPage, '13-scenario-zh-peer-swarm')
  })

  test('the compact layout keeps each page and its disclosure reachable', async ({ orcaPage }) => {
    await openSettings(orcaPage, {
      swarmLaunchTermsStructured: STRUCTURED_TERMS,
      swarmLaunchTerms: '',
      peerLaunchProfile: ''
    })
    await orcaPage.setViewportSize({ width: 820, height: 720 })

    await selectSection(orcaPage, 'Agent Orchestration')
    await expect(orcaPage.getByText('Nested worker depth', { exact: true })).toBeVisible()
    await expect(orcaPage.getByRole('button', { name: 'Back to app' })).toBeVisible()
    await shot(orcaPage, '06-scenario-narrow-agent-orchestration')

    await selectSection(orcaPage, 'Swarm Coordinator')
    const previewToggle = orcaPage.getByRole('button', { name: /Text the brief will carry/ })
    await expect(previewToggle).toBeVisible()
    await previewToggle.click()
    await expect(orcaPage.locator('[data-swarm-launch-terms-preview]')).toBeVisible()
    await shot(orcaPage, '07-scenario-narrow-swarm-coordinator')

    await selectSection(orcaPage, 'Peer Swarm')
    await expect(orcaPage.locator('[data-peer-host-policy]')).toBeVisible()
    const legacyToggle = orcaPage.getByRole('button', { name: /Import an old Peer trial document/ })
    await expect(legacyToggle).toBeVisible()
    await legacyToggle.click()
    await expect(orcaPage.getByLabel('Legacy Peer launch profile (import only)')).toBeVisible()
    await shot(orcaPage, '08-scenario-narrow-peer-swarm')
  })
})
