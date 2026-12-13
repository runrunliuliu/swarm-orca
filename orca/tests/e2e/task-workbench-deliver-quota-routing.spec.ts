import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ElectronApplication, Page } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'
import { getGoldenStubAgentLaunchEnv } from './helpers/golden-stub-agent'
import {
  ensureTerminalVisible,
  switchToWorktree,
  waitForActiveWorktree,
  waitForSessionReady
} from './helpers/store'
import { worktreeRowSurface } from './worktree-row-locators'

/**
 * Issue #289 end to end: the delivery confirmation's model Select is fed by the
 * executing host's real `agent-quota-routing.json`, and the value submitted is
 * the candidate's launch `modelId` — never the TOML `profile` alias.
 *
 * What is real: the Electron app, the main-process quota-routing service
 * (`quotaRouting:listCandidates` reads the cached config the spec wrote into
 * the isolated `userData` dir and reloaded through the real IPC), the whole
 * renderer chain (describe → enrich → Select → submit revalidation → launch),
 * and a real PTY spawn of the golden-stub wrapper that records its argv.
 *
 * What is synthetic: the routing config itself (3 enabled codex candidates —
 * one whose `profile` alias differs from its `modelId` — plus 1 disabled), the
 * detected-agent pin (detection is not what #289 is about), and the agent
 * command (the golden stub under a shell wrapper, same shape as
 * task-workbench-deliver-prompt-submit.spec.ts).
 *
 * Screenshots: set ORCA_E2E_SCREENSHOT_DIR to keep the two scenario stills;
 * unset, the spec writes nothing outside the test's own fixtures.
 */
const STUB_SCRIPT = path.join(
  process.cwd(),
  'tests',
  'e2e',
  'fixtures',
  'golden-stub-agent',
  'golden-stub-agent.js'
)
const SCREENSHOT_DIR = process.env.ORCA_E2E_SCREENSHOT_DIR
const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-deliver-quota-'))
const reportDir = path.join(fixtureRoot, 'reports')
const wrapperLog = path.join(fixtureRoot, 'wrapper.log')
const isWindows = process.platform === 'win32'
const wrapperPath = path.join(fixtureRoot, isWindows ? 'agent-wrapper.cmd' : 'agent-wrapper.sh')
const WRAPPER_ARG = '--fake-agent'

mkdirSync(reportDir, { recursive: true })
writeFileSync(
  wrapperPath,
  isWindows
    ? `@echo off\r\necho %* >> "${wrapperLog}"\r\n"${process.execPath}" "${STUB_SCRIPT}" %*\r\n`
    : `#!/bin/sh\nprintf '%s\\n' "$*" >> "${wrapperLog}"\nexec "${process.execPath}" "${STUB_SCRIPT}" "$@"\n`,
  'utf8'
)
if (!isWindows) {
  chmodSync(wrapperPath, 0o755)
}

test.use({
  launchEnv: {
    ...getGoldenStubAgentLaunchEnv(),
    ORCA_E2E_STUB_PASTE_READY: '1',
    ORCA_E2E_STUB_REPORT_DIR: reportDir
  }
})

test.afterAll(() => {
  if (process.env.ORCA_E2E_KEEP_FIXTURES === '1') {
    console.log(`[deliver-quota] fixtures kept at ${fixtureRoot}`)
    return
  }
  rmSync(fixtureRoot, { recursive: true, force: true })
})

// The scenario fixture: codex candidates in config order. `speedy` is the
// alias whose `profile` must never reach argv; `deep` is the persisted
// default (the second enabled option); `luna` proves order; `off-hours` is
// disabled and must not appear in the Select at all.
const ALIAS_MODEL = { profile: 'speedy', modelId: 'gpt-5.6-sol' }
const DEFAULT_MODEL = { profile: 'deep', modelId: 'gpt-5.6-terra' }
const THIRD_MODEL = { profile: 'luna', modelId: 'gpt-5.6-luna' }
const DISABLED_MODEL = { profile: 'off-hours', modelId: 'gpt-5.6-off', enabled: false }

const QUOTA_CONFIG = {
  schemaVersion: 1,
  pools: [
    {
      poolId: 'codex_e2e',
      label: 'Codex E2E',
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 600
    }
  ],
  candidates: [
    { ...ALIAS_MODEL, candidateId: 'codex:speedy', agent: 'codex', poolId: 'codex_e2e', enabled: true, allowedTaskTiers: ['light', 'standard', 'heavy'], taskAffinity: {} },
    { ...DEFAULT_MODEL, candidateId: 'codex:deep', agent: 'codex', poolId: 'codex_e2e', enabled: true, allowedTaskTiers: ['light', 'standard', 'heavy'], taskAffinity: {} },
    { ...THIRD_MODEL, candidateId: 'codex:luna', agent: 'codex', poolId: 'codex_e2e', enabled: true, allowedTaskTiers: ['light', 'standard', 'heavy'], taskAffinity: {} },
    { ...DISABLED_MODEL, candidateId: 'codex:off-hours', agent: 'codex', poolId: 'codex_e2e', enabled: false, allowedTaskTiers: ['light', 'standard', 'heavy'], taskAffinity: {} }
  ]
}

type StubReport = {
  argv: string[]
  cwd: string
  submissions: { text: string; at: string }[]
}

function reportPaths(): string[] {
  return readdirSync(reportDir).filter((name) => name.endsWith('.json'))
}

async function waitForLinkedWorktree(
  page: Page,
  mainWorktreePath: string
): Promise<{ id: string; path: string }> {
  let found: { id: string; path: string } | null = null
  await expect
    .poll(
      async () => {
        found = await page.evaluate(
          (mainPath: string) => {
            const store = window.__store
            if (!store) {
              return null
            }
            const worktrees = Object.values(store.getState().worktreesByRepo).flat() as {
              id: string
              path: string
            }[]
            const linked = worktrees.find((worktree) => worktree.path !== mainPath)
            return linked ? { id: linked.id, path: linked.path } : null
          },
          mainWorktreePath
        )
        return found !== null
      },
      { timeout: 60_000, message: 'the seeded linked worktree never appeared' }
    )
    .toBe(true)
  const resolved = found as { id: string; path: string } | null
  if (!resolved) {
    throw new Error('unreachable: poll resolved true without a worktree')
  }
  return resolved
}

/** Write the synthetic routing config into this app's isolated userData dir,
 *  reload the real service through the real IPC, then pin codex as the
 *  detected/default agent launching through the stub wrapper. */
async function prepareQuotaDelivery(
  page: Page,
  electronApp: ElectronApplication,
  defaultModel: string
): Promise<void> {
  const userDataDir = await electronApp.evaluate(({ app }) => app.getPath('userData'))
  writeFileSync(
    path.join(userDataDir, 'agent-quota-routing.json'),
    `${JSON.stringify(QUOTA_CONFIG, null, 2)}\n`
  )
  await page.evaluate(async ({ wrapper, arg, defaultModel }) => {
    const store = window.__store
    if (!store) {
      throw new Error('window.__store is not available')
    }
    await store.getState().updateSettings({
      // Why English: the option names asserted below are the en catalog copy;
      // the host locale would translate them (same reason as the quota page spec).
      uiLanguage: 'en',
      defaultTuiAgent: 'codex',
      agentCmdOverrides: { codex: wrapper },
      agentDefaultArgs: { codex: arg },
      deliveryModels: { codex: defaultModel }
    })
    // Why pin detection: #289 is about the model row, not agent discovery —
    // a slow real probe must not turn this into a no-agent assertion.
    store.setState((state) => ({ ...state, detectedAgentIds: ['codex'] }))
    // The service cached 'missing' at boot; the file landed after, so reload
    // through the same IPC the page's Reload button uses.
    await window.api.quotaRouting.reloadConfig()
  }, { wrapper: wrapperPath, arg: WRAPPER_ARG, defaultModel })
}

async function openDeliveryConfirm(page: Page, worktreeId: string): Promise<void> {
  await worktreeRowSurface(page, worktreeId).click({ button: 'right', force: true })
  const deliver = page.getByTestId('worktree-context-menu-deliver')
  await expect(deliver).toBeVisible({ timeout: 15_000 })
  await deliver.click()
  await expect(page.getByTestId('task-workbench-deliver-confirm')).toBeVisible({
    timeout: 15_000
  })
  const targetBranch = page.getByTestId('task-workbench-deliver-target-branch')
  if ((await targetBranch.inputValue()).trim() === '') {
    await targetBranch.fill('master')
  }
}

function deliveryReports(linkedPath: string): { path: string; report: StubReport }[] {
  return reportPaths()
    .map((name) => {
      const reportPath = path.join(reportDir, name)
      return {
        path: reportPath,
        report: JSON.parse(readFileSync(reportPath, 'utf8')) as StubReport
      }
    })
    // Probes run the same wrapper without the fake-agent arg; only the real
    // launch carries it, inside the delivered workspace.
    .filter(
      (entry) => entry.report.cwd === linkedPath && entry.report.argv.includes(WRAPPER_ARG)
    )
}

async function screenshot(name: string, target: Page | ReturnType<Page['locator']>): Promise<void> {
  if (!SCREENSHOT_DIR) {
    return
  }
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  await target.screenshot({
    path: path.join(SCREENSHOT_DIR, name),
    animations: 'disabled'
  })
}

test.beforeEach(() => {
  // The report dir and wrapper log are shared across this file's tests; each
  // test starts from a clean slate so report counts cannot leak across apps.
  for (const name of reportPaths()) {
    rmSync(path.join(reportDir, name), { force: true })
    rmSync(`${path.join(reportDir, name)}.stdin`, { force: true })
  }
  writeFileSync(wrapperLog, '', 'utf8')
})

test('the model Select lists the enabled quota candidates and submits the launch modelId', async ({
  electronApp,
  orcaPage,
  testRepoPath
}) => {
  test.setTimeout(240_000)
  await waitForSessionReady(orcaPage)
  await waitForActiveWorktree(orcaPage)
  const linked = await waitForLinkedWorktree(orcaPage, testRepoPath)
  await expect
    .poll(
      async () => {
        await switchToWorktree(orcaPage, linked.id)
        return await orcaPage.evaluate(() => window.__store?.getState().activeWorktreeId ?? null)
      },
      { timeout: 60_000, message: 'the delivered workspace never became active' }
    )
    .toBe(linked.id)
  await ensureTerminalVisible(orcaPage)
  await prepareQuotaDelivery(orcaPage, electronApp, DEFAULT_MODEL.modelId)

  await openDeliveryConfirm(orcaPage, linked.id)
  const confirm = orcaPage.getByTestId('task-workbench-deliver-confirm')
  const modelSelect = orcaPage.getByTestId('task-workbench-deliver-model')

  // The persisted default is the second enabled option and is already picked.
  await expect(modelSelect).toContainText(DEFAULT_MODEL.modelId, { timeout: 30_000 })
  await screenshot('01-scenario-prefilled-closed.png', confirm)

  // Expand: exactly "Agent default" + the 3 enabled candidates; the disabled
  // one is absent, and the alias option shows both its profile and modelId.
  await modelSelect.click()
  const options = orcaPage.getByRole('option')
  await expect(options).toHaveCount(4, { timeout: 15_000 })
  await expect(orcaPage.getByRole('option', { name: /Agent default/ })).toBeVisible()
  await expect(orcaPage.getByRole('option', { name: /speedy/ })).toContainText(ALIAS_MODEL.modelId)
  await expect(orcaPage.getByRole('option', { name: /deep/ })).toBeVisible()
  await expect(orcaPage.getByRole('option', { name: /luna/ })).toBeVisible()
  await expect(orcaPage.getByRole('option', { name: /off-hours/ })).toHaveCount(0)
  await expect(orcaPage.getByRole('option', { name: /gpt-5\.6-off/ })).toHaveCount(0)
  await screenshot('02-scenario-dropdown-expanded.png', orcaPage)

  // Pick the alias candidate and submit: argv must carry the modelId, never
  // the 'speedy' profile that names it in the config.
  await orcaPage.getByRole('option', { name: /speedy/ }).click()
  await orcaPage.getByTestId('task-workbench-deliver-submit').click()

  await expect
    .poll(() => deliveryReports(linked.path).length, {
      timeout: 120_000,
      message: 'the configured agent command never started in the delivered workspace'
    })
    .toBe(1)
  const report = deliveryReports(linked.path)[0]!.report
  const modelFlag = report.argv.indexOf('-m')
  expect(modelFlag).toBeGreaterThanOrEqual(0)
  expect(report.argv[modelFlag + 1]).toBe(ALIAS_MODEL.modelId)
  expect(report.argv).not.toContain(ALIAS_MODEL.profile)
  expect(report.argv.join(' ')).not.toContain('off-hours')
})

test('choosing "Agent default" launches without any model flag', async ({
  electronApp,
  orcaPage,
  testRepoPath
}) => {
  test.setTimeout(240_000)
  await waitForSessionReady(orcaPage)
  await waitForActiveWorktree(orcaPage)
  const linked = await waitForLinkedWorktree(orcaPage, testRepoPath)
  await expect
    .poll(
      async () => {
        await switchToWorktree(orcaPage, linked.id)
        return await orcaPage.evaluate(() => window.__store?.getState().activeWorktreeId ?? null)
      },
      { timeout: 60_000, message: 'the delivered workspace never became active' }
    )
    .toBe(linked.id)
  await ensureTerminalVisible(orcaPage)
  await prepareQuotaDelivery(orcaPage, electronApp, DEFAULT_MODEL.modelId)

  await openDeliveryConfirm(orcaPage, linked.id)
  const modelSelect = orcaPage.getByTestId('task-workbench-deliver-model')
  await expect(modelSelect).toContainText(DEFAULT_MODEL.modelId, { timeout: 30_000 })

  // Explicitly pick "Agent default" — the sentinel submits as no --model at
  // all, not the literal word 'default'.
  await modelSelect.click()
  await orcaPage.getByRole('option', { name: /Agent default/ }).click()
  await orcaPage.getByTestId('task-workbench-deliver-submit').click()

  await expect
    .poll(() => deliveryReports(linked.path).length, {
      timeout: 120_000,
      message: 'the configured agent command never started in the delivered workspace'
    })
    .toBe(1)
  const argv = deliveryReports(linked.path)[0]!.report.argv
  expect(argv).not.toContain('-m')
  expect(argv).not.toContain('--model')
  expect(argv).not.toContain('default')
  expect(argv.join(' ')).not.toContain('gpt-5.6')
})
