import type { ElectronApplication, Page } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'
import { startScenarioEvidence } from './helpers/evidence-capture'
import { openSidebarWorkspaceComposer } from './helpers/sidebar-project-dialog'
import { waitForActiveWorktree, waitForSessionReady } from './helpers/store'

/**
 * Issue #99, in the real renderer: the structured launch-terms form has to produce the text the
 * Coordinator brief carries, and the composer has to show that same text before create.
 *
 * What this covers that the unit tests cannot: the two surfaces read the setting through the real
 * store and IPC, so "saved", "previewed" and "carried" are the same value only if the wiring is
 * right. The screenshots and the clip are artefacts of this run, not fixtures.
 *
 * What it deliberately does not cover: any Run or Coordinator behaviour — nothing here creates a
 * workspace, so no spend, no grant, no terminal. It also does not claim the grant enforces the
 * values (it does not; the fields are declarations).
 *
 * Evidence uses the repository's B lane (`helpers/evidence-capture.ts`): each test opens
 * `startScenarioEvidence` before touching the app and closes it with `finish`, which writes
 * `pr-evidence/<slug>/manifest.json` with every image hashed and the clip (or its degradation)
 * described. Nothing here writes screenshots by hand, and nothing here needs a mapped X window: the
 * clip comes from `BrowserWindow.capturePage()` inside the app, not from an external grab.
 *
 * What the clip is worth, measured: the app body of each test is about 3 s, so a 250 ms forced-paint
 * interval yields 4-7 frames spanning 0.7-1.7 s (a capture that lands during a render took ~0.8 s).
 * That is a slide strip of the states in the right order. A real-time clip is a different mechanism
 * (mapped window plus an external 15 fps X11 grab), and nothing in this spec invents one.
 *
 * Run it as lane B (see `swarm/docs/testing/e2e-evidence.md`):
 *
 *   DISPLAY=:97 SKIP_BUILD=1 ORCA_CAPTURE_EVIDENCE=1 ORCA_E2E_EVIDENCE_RECORDING=1 \
 *     node node_modules/playwright/cli.js test --config tests/playwright.config.ts \
 *     --project electron-headless --workers=1 tests/e2e/swarm-launch-terms-form.spec.ts
 *
 * `ORCA_CAPTURE_EVIDENCE` turns the artefacts on; `ORCA_E2E_EVIDENCE_RECORDING` adds the clip. Run
 * without either and the spec is an ordinary A-lane test that leaves no files behind.
 */

const SLUG_FORM = 'issue-99-launch-terms-form'
const SLUG_COMPOSER = 'issue-99-composer-summary'

const COMMAND =
  'DISPLAY=:97 SKIP_BUILD=1 ORCA_CAPTURE_EVIDENCE=1 ORCA_E2E_EVIDENCE_RECORDING=1 ' +
  'ORCA_EVIDENCE_VIEWPORT=1600x2200 node node_modules/playwright/cli.js test ' +
  '--config tests/playwright.config.ts --project electron-headless --workers=1 ' +
  'tests/e2e/swarm-launch-terms-form.spec.ts'

/** What neither scenario observes, stated once so both manifests carry the same limitations. */
function notCaptured(recordingEnabled: boolean): string[] {
  const gaps = [
    'No Coordinator and no Run: nothing is created, so what the brief does with these values after launch (or whether the grant enforces them) is unobserved; the fields are declarations.',
    'Clip pacing is a sampling request, not a frame rate: measured on this host (Xvfb, headless launch), capturePage() took 14-25 ms while the app was idle but about 0.8 s when it landed during a render, so a ~3 s scenario body came back as 4-7 frames. The clip shows the states in order; continuous motion is not in it.',
    'No real-time X11 grab was taken. It is possible here — measured on this host: with the window mapped (ORCA_E2E_FORCE_HEADFUL=1) an external x11grab of :97 recorded real pixels at 15 fps, while an unmapped window grabs as black (YAVG=16). The repository has no helper for that grab, so this package does not claim one.',
    'Clip duration is measured, never asserted equal to the captured span: compare `recordings[0].durationSec` (the span the frames cover) with `videoDurationSec` (what the file holds). When they differ, `recording-1-frames/` plus `timings.json` is the artefact to trust, not the mp4.',
    'Typed text is visible in the clip and in the stills: they are local evidence and were not redacted.'
  ]
  if (!recordingEnabled) {
    gaps.push(
      'No clip: this run set ORCA_CAPTURE_EVIDENCE but not ORCA_E2E_EVIDENCE_RECORDING, so only stills were captured — this is an unobserved span, not a recording failure.'
    )
  }
  return gaps
}

const LEGACY_TEXT = 'budget: 99 (written before the form existed)'
const FAR_FUTURE = '2030-01-05T18:00'
const ARCHIVE_PATH = '/tmp/orca-e2e-evidence-archive'

/**
 * Fill the virtual screen with the app window when a human (or an external recorder) is watching.
 *
 * Off by default: a headless CI run must not steal focus or depend on a display size. This is not
 * how the B-lane clip is made — that one captures the page inside the app — but a *mapped* window is
 * what an X11 grab needs, and this is the measured switch for it: with it set, an external x11grab
 * of the display recorded real pixels, while an unmapped window grabs as black.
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

async function openLaunchTermsPane(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window.__store!.getState()
    state.openSettingsTarget({
      pane: 'swarm-coordinator',
      repoId: null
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
  const evidence = await startScenarioEvidence({
    page: orcaPage,
    electronApp,
    slug: SLUG_FORM
  })
  try {
    await showWindowForRecording(electronApp)
    await sizeWindowForEvidence(electronApp)
    await waitForSessionReady(orcaPage)
    await waitForActiveWorktree(orcaPage)
    // Pin English: the form and composer chrome are asserted in English; the brief's zh lines
    // come from the serializer, not the UI locale.
    await orcaPage.evaluate(() =>
      window.__store!.getState().updateSettings({ uiLanguage: 'en' })
    )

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
    await evidence.capture(
      '01-scenario-legacy-text-in-supplement.png',
      'Pre-form text sits verbatim in the supplement, and no budget field has been inferred from it.'
    )

    await orcaPage.getByLabel('Spend').selectOption('usd')
    await orcaPage.getByLabel('USD amount').fill('40')
    await orcaPage.getByLabel('Deadline').fill(FAR_FUTURE)
    await orcaPage.getByLabel('Attempts per Task').fill('3')
    await orcaPage.getByLabel('Evidence archive').fill(ARCHIVE_PATH)
    await orcaPage.getByLabel('Merge', { exact: true }).selectOption('allow')
    await orcaPage.getByLabel('Merge target branch').fill('main')

    // The preview collapsible is collapsed by default; open it before asserting its text.
    await orcaPage.getByRole('button', { name: 'Text the brief will carry' }).click()
    const preview = orcaPage.locator('[data-swarm-launch-terms-preview]')
    await expect(preview).toContainText('预算：USD 40.00 上限')
    await expect(preview).toContainText('每 Task 尝试上限：3 次（含首次尝试）')
    await expect(preview).toContainText(`可写根（执行主机绝对路径）：${ARCHIVE_PATH}（证据归档）`)
    await expect(preview).toContainText('- 合并：允许（目标分支 main）')
    await expect(preview).toContainText(LEGACY_TEXT)
    // Element capture: the section is taller than the viewport, and a viewport shot cut off the
    // preview and the grant rows this issue is about.
    await evidence.capture(
      '02-scenario-form-preview.png',
      'Filled form plus the preview text the brief will carry, including the inherited supplement.',
      { locator: preview }
    )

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
    expect(saved.structured?.permissions).toMatchObject({
      merge: 'allow',
      mergeTargetBranch: 'main'
    })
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
    await evidence.capture(
      '03-scenario-invalid-path-refused.png',
      'Relative archive path: the alert is shown and the previously saved absolute path is still what the store holds.'
    )

    // Restore so the composer half of the test reads the intended authorization.
    await orcaPage.getByLabel('Evidence archive').fill(ARCHIVE_PATH)
    await expect(orcaPage.getByRole('alert')).toHaveCount(0)

    await evidence.finish({
      slug: SLUG_FORM,
      issue: 99,
      command: COMMAND,
      notCaptured: notCaptured(evidence.recordingEnabled),
      note: 'Form only: the value is asserted through the store and IPC, not through a brief that was sent.'
    })
  } catch (error) {
    await evidence.abort()
    throw error
  }
})

test('the composer shows the same authorization before create, and only for a swarm start', async ({
  electronApp,
  orcaPage
}) => {
  test.setTimeout(180_000)
  const evidence = await startScenarioEvidence({
    page: orcaPage,
    electronApp,
    slug: SLUG_COMPOSER
  })
  try {
    await showWindowForRecording(electronApp)
    await sizeWindowForEvidence(electronApp)
    await waitForSessionReady(orcaPage)
    await waitForActiveWorktree(orcaPage)
    await orcaPage.evaluate(() =>
      window.__store!.getState().updateSettings({ uiLanguage: 'en' })
    )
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
    await evidence.capture(
      '01-scenario-composer-authorization-summary.png',
      'Composer in swarm mode: the authorization block, for the same stored terms the form wrote.',
      { locator: dialog }
    )
    await evidence.capture(
      '02-scenario-composer-window.png',
      'The same composer in window context, so the block is not read out of an isolated element shot.'
    )

    // max_workers stays the composer's single value; the form does not duplicate it.
    await expect(dialog.getByLabel('max_workers')).toHaveValue('4')

    await evidence.finish({
      slug: SLUG_COMPOSER,
      issue: 99,
      command: COMMAND,
      notCaptured: notCaptured(evidence.recordingEnabled),
      note: 'The summary is read before create; no workspace was created, so no Coordinator was started.'
    })
  } catch (error) {
    await evidence.abort()
    throw error
  }
})
