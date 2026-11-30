import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { ElectronApplication, Locator, Page } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'
import { openSidebarWorkspaceComposer } from './helpers/sidebar-project-dialog'
import { waitForActiveWorktree, waitForSessionReady } from './helpers/store'

/**
 * Issue #99, in the real renderer: the structured launch-terms form has to produce the text the
 * Coordinator brief carries, and the composer has to show that same text before create.
 *
 * What this covers that the unit tests cannot: the two surfaces read the setting through the real
 * store and IPC, so "saved", "previewed" and "carried" are the same value only if the wiring is
 * right. The screenshots are artifacts of this run, not fixtures.
 *
 * What it deliberately does not cover: any Run or Coordinator behaviour — nothing here creates a
 * workspace, so no spend, no grant, no terminal. It also does not claim the grant enforces the
 * values (it does not; the fields are declarations).
 */
// Why `pr-evidence/` and not `test-results/`: Playwright wipes its output directory at the start of
// every run, which deleted the first set of screenshots before anyone could look at them. This path
// is gitignored as "local PR evidence", so the artifacts survive a re-run and never enter a commit.
const SHOT_DIR = path.join(process.cwd(), process.env.ORCA_E2E_SHOT_DIR ?? 'pr-evidence/issue-99')

const LEGACY_TEXT = 'budget: 99 (written before the form existed)'
const FAR_FUTURE = '2030-01-05T18:00'
const ARCHIVE_PATH = '/tmp/orca-e2e-evidence-archive'

/**
 * Fill the virtual screen with the app window when a human (or a screen recorder) is watching.
 *
 * Off by default: a headless CI run must not steal focus or depend on a display size. `--project
 * electron-headful` is not the switch here because it also gates on a `@headful` grep tag, and this
 * spec is meant to run in either project.
 */
async function showWindowForRecording(electronApp: ElectronApplication): Promise<void> {
  if (process.env.ORCA_SHOW_WINDOW !== '1') {
    return
  }
  await electronApp.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window?.setBounds({ x: 0, y: 0, width: 1920, height: 1200 })
    window?.show()
    window?.focus()
  })
}

/** A tall window, because the launch-terms section is ~1500 CSS px and the settings pane clips. */
async function sizeWindowForEvidence(electronApp: ElectronApplication): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1600, height: 2200 })
  })
}

async function shoot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`), fullPage: false })
}

/**
 * Why element captures: the form is taller than the viewport, and a viewport shot cut off exactly
 * the preview and the grant rows this issue is about.
 */
async function shootElement(locator: Locator, name: string): Promise<void> {
  mkdirSync(SHOT_DIR, { recursive: true })
  await locator.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) })
}

async function openLaunchTermsPane(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window.__store!.getState()
    state.openSettingsTarget({
      pane: 'orchestration',
      repoId: null,
      sectionId: 'swarm-launch-terms'
    })
    state.openSettingsPage()
  })
  await expect(page.getByText('Swarm Coordinator launch terms', { exact: true })).toBeVisible({
    timeout: 30_000
  })
}

/**
 * Seed the value test 1 produced through the form.
 *
 * Why not reuse the previous test's profile: each spec file gets a fresh Electron app with its own
 * userData dir, so settings never leak between tests. The composer test is about the composer
 * surface, so it states its input directly instead of driving the form a second time.
 */
async function seedStructuredTerms(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await window.__store!.getState().updateSettings({
      swarmLaunchTerms: '',
      swarmLaunchTermsStructured: {
        version: 1,
        budget: { mode: 'usd', usd: 40 },
        deadline: '2030-01-05T18:00:00+08:00',
        attemptsPerTask: 3,
        writableRoots: {
          devWorktree: '',
          evidenceArchive: '/tmp/orca-e2e-evidence-archive',
          ledger: '',
          extra: []
        },
        permissions: {
          deliver: 'allow',
          openPullRequest: 'unset',
          merge: 'allow',
          mergeTargetBranch: 'main',
          publishControlPlane: 'unset',
          switchControlPlanePointer: 'unset',
          restartService: 'unset',
          startIsolatedDevRuntime: 'unset',
          productionRuntimeContrast: 'unset'
        },
        supplement: ''
      }
    })
  })
}

function readPersistedTerms(page: Page): Promise<unknown> {
  return page.evaluate(() => {
    const settings = window.__store!.getState().settings as {
      swarmLaunchTerms?: string
      swarmLaunchTermsStructured?: unknown
    }
    return {
      legacy: settings.swarmLaunchTerms ?? '',
      structured: settings.swarmLaunchTermsStructured ?? null
    }
  })
}

test('the settings form previews and saves what the Coordinator brief will carry', async ({
  electronApp,
  orcaPage
}) => {
  test.setTimeout(180_000)
  await showWindowForRecording(electronApp)
  await sizeWindowForEvidence(electronApp)
  await waitForSessionReady(orcaPage)
  await waitForActiveWorktree(orcaPage)

  // Why seed a legacy value first: the form must carry it into the supplement verbatim and must
  // not read a budget out of it — an inferred authorization is one the user never confirmed.
  await orcaPage.evaluate(async (legacy) => {
    await window.__store!.getState().updateSettings({
      swarmLaunchTerms: legacy,
      swarmLaunchTermsStructured: undefined
    })
  }, LEGACY_TEXT)

  await openLaunchTermsPane(orcaPage)

  const supplement = orcaPage.getByLabel('Supplement (adds to the fields, never overrides them)')
  await expect(supplement).toHaveValue(LEGACY_TEXT)
  await expect(orcaPage.getByLabel('USD amount')).toHaveCount(0)
  await shoot(orcaPage, '01-legacy-carried-into-supplement')

  await orcaPage.getByLabel('Spend').selectOption('usd')
  await orcaPage.getByLabel('USD amount').fill('40')
  await orcaPage.getByLabel('Deadline').fill(FAR_FUTURE)
  await orcaPage.getByLabel('Attempts per Task').fill('3')
  await orcaPage.getByLabel('Evidence archive').fill(ARCHIVE_PATH)
  await orcaPage.getByLabel('Merge', { exact: true }).selectOption('allow')
  await orcaPage.getByLabel('Merge target branch').fill('main')

  const preview = orcaPage.locator('[data-swarm-launch-terms-preview]')
  await expect(preview).toContainText('预算：USD 40.00 上限')
  await expect(preview).toContainText('每 Task 尝试上限：3 次（含首次尝试）')
  await expect(preview).toContainText(`可写根（执行主机绝对路径）：${ARCHIVE_PATH}（证据归档）`)
  await expect(preview).toContainText('- 合并：允许（目标分支 main）')
  await expect(preview).toContainText(LEGACY_TEXT)
  await shoot(orcaPage, '02-structured-terms-with-preview')

  const saved = (await readPersistedTerms(orcaPage)) as {
    legacy: string
    structured: {
      budget: { mode: string; usd: number }
      attemptsPerTask: number
      writableRoots: { evidenceArchive: string }
      permissions: { merge: string; mergeTargetBranch: string }
      supplement: string
    } | null
  }
  expect(saved.structured?.budget).toEqual({ mode: 'usd', usd: 40 })
  expect(saved.structured?.attemptsPerTask).toBe(3)
  expect(saved.structured?.writableRoots.evidenceArchive).toBe(ARCHIVE_PATH)
  expect(saved.structured?.permissions).toMatchObject({ merge: 'allow', mergeTargetBranch: 'main' })
  expect(saved.structured?.supplement).toBe(LEGACY_TEXT)
  // The legacy record is cleared only because its text now lives in the supplement verbatim.
  expect(saved.legacy).toBe('')

  // A relative path is refused: the value is reported and nothing is written, so a stale valid
  // value stays in effect instead of a half-applied form.
  await orcaPage.getByLabel('Evidence archive').fill('archive/run-7')
  await expect(orcaPage.getByRole('alert')).toContainText(
    'Use an absolute path on the executing host'
  )
  await expect(orcaPage.getByText(/Not saved: fix the item below first/)).toBeVisible()
  const afterInvalid = (await readPersistedTerms(orcaPage)) as {
    structured: { writableRoots: { evidenceArchive: string } } | null
  }
  expect(afterInvalid.structured?.writableRoots.evidenceArchive).toBe(ARCHIVE_PATH)
  await shoot(orcaPage, '03-invalid-path-not-saved')

  // Restore so the composer half of the test reads the intended authorization.
  await orcaPage.getByLabel('Evidence archive').fill(ARCHIVE_PATH)
  await expect(orcaPage.getByRole('alert')).toHaveCount(0)
})

test('the composer shows the same authorization before create, and only for a swarm start', async ({
  electronApp,
  orcaPage
}) => {
  test.setTimeout(180_000)
  await showWindowForRecording(electronApp)
  await sizeWindowForEvidence(electronApp)
  await waitForSessionReady(orcaPage)
  await waitForActiveWorktree(orcaPage)
  await seedStructuredTerms(orcaPage)

  await openSidebarWorkspaceComposer(orcaPage)
  const dialog = orcaPage.getByRole('dialog', { name: /Create (Workspace|Worktree)/i })
  await expect(dialog).toBeVisible()
  const summary = dialog.locator('[data-new-workspace-launch-terms-summary]')
  // Single agent carries no Coordinator authorization at all.
  await expect(summary).toHaveCount(0)

  await dialog.getByRole('button', { name: /Swarm Coordinator/ }).click()
  await expect(summary).toBeVisible()
  await expect(summary).toContainText('Authorization this launch carries')
  await expect(summary).toContainText('预算：USD 40.00 上限')
  await expect(summary).toContainText('每 Task 尝试上限：3 次（含首次尝试）')
  await expect(summary).toContainText('a change never reaches a session that already started')
  await shootElement(dialog, '04-composer-authorization-summary')
  await shoot(orcaPage, '05-composer-window-context')

  // max_workers stays the composer's single value; the form does not duplicate it.
  await expect(dialog.getByLabel('max_workers')).toHaveValue('4')
})
