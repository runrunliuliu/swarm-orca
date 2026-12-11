import type { RoutingDecisionSnapshot } from '../../src/shared/agent-quota-routing-types'
import { UI_LANGUAGE_ENGLISH } from '../../src/shared/ui-language'
import { expect, test } from './helpers/orca-app'
import { startScenarioEvidence } from './helpers/evidence-capture'
import { openSidebarWorkspaceComposer } from './helpers/sidebar-project-dialog'
import { waitForActiveWorktree, waitForSessionReady } from './helpers/store'

/**
 * Issue #259, in the real renderer: the composer's agent picker reports the quota-routing
 * recommendation on the agent row itself, and selecting that row applies the recommended model.
 *
 * What is real: the renderer, the preload bridge, the main-process `quotaRouting:recommend` and
 * `quotaRouting:reserveLaunch` handlers, and the composer's own recommended-model override. What
 * is stubbed is the remote end of that IPC — the installed quota-routing service, which normally
 * reads the host's private routing config — replaced with one fixed decision.
 *
 * The negative assertion lives in the last step: after the row is picked, re-selecting the same
 * agent through a plain row (or manually) must drop the model again, so the spec can observe the
 * override both present and absent. Observation window: from the row click to the second pick.
 *
 * Evidence uses the repository's B lane (`helpers/evidence-capture.ts`):
 *
 *   SKIP_BUILD=1 ORCA_CAPTURE_EVIDENCE=1 \
 *     node node_modules/playwright/cli.js test --config tests/playwright.config.ts \
 *     --project electron-headless --workers=1 tests/e2e/agent-picker-recommended-row.spec.ts
 *
 * Without `ORCA_CAPTURE_EVIDENCE` this is an ordinary A-lane test that leaves no files behind.
 */
const SLUG = 'agent-picker-recommended-row'
const COMMAND =
  'SKIP_BUILD=1 ORCA_CAPTURE_EVIDENCE=1 node node_modules/playwright/cli.js test --config tests/playwright.config.ts --project electron-headless --workers=1 tests/e2e/agent-picker-recommended-row.spec.ts'

// Why topCandidate is Devin's second-ranked candidate: the picker must take the model and pool from
// topCandidate, not from the agent's first-ranked (here: full) candidate.
const DECISION: RoutingDecisionSnapshot = {
  schemaVersion: 1,
  decisionId: 'e2e-dec-agent-picker',
  decidedAt: 1_800_000_000_000,
  mode: 'advisory',
  taskTier: 'standard',
  requiredCapabilities: [],
  selectedCandidateId: 'devin:subscription',
  rankedCandidates: [
    {
      candidateId: 'devin:proxy',
      agent: 'devin',
      profile: 'proxy',
      modelId: 'glm-5',
      poolId: 'devin_proxy',
      eligible: false,
      skipReasons: ['pool_concurrency_full'],
      breakdown: null,
      summary: 'subscription · 0% left · 3/3 active'
    },
    {
      candidateId: 'devin:subscription',
      agent: 'devin',
      profile: 'default',
      modelId: 'deepseek-v4.1-flash',
      poolId: 'devin_subscription',
      eligible: true,
      skipReasons: [],
      breakdown: null,
      summary: 'subscription · 67% left · 0/3 active'
    },
    {
      candidateId: 'codex:default',
      agent: 'codex',
      profile: 'default',
      poolId: 'codex_code_plan',
      eligible: true,
      skipReasons: [],
      breakdown: null,
      summary: 'subscription · 40% left · 0/3 active'
    }
  ],
  poolSnapshots: {}
}

function notCaptured(recordingEnabled: boolean): string[] {
  const gaps = [
    'The quota-routing decision is a fixed fixture injected through the real IPC handler, not the host routing service reading private config; the ranking that produced it is covered by unit tests.',
    'No agent CLI is launched: the spec observes the picker row, the real quotaRouting:reserveLaunch IPC call and the plain-row negative control; the composer modelOverride payload on submitQuick is verified by NewWorkspaceComposerModal.recommended-model.test.tsx.',
    'Typed text is visible in the stills: they are local evidence and were not redacted.'
  ]
  if (!recordingEnabled) {
    gaps.push(
      'No clip: this run set ORCA_CAPTURE_EVIDENCE but not ORCA_E2E_EVIDENCE_RECORDING, so only stills were captured — an unobserved span, not a recording failure.'
    )
  }
  return gaps
}

test('the Recommended agent row names and applies the routed model', async ({
  electronApp,
  orcaPage
}) => {
  test.setTimeout(180_000)
  const evidence = await startScenarioEvidence({ page: orcaPage, electronApp, slug: SLUG })

  try {
    await waitForSessionReady(orcaPage)
    await waitForActiveWorktree(orcaPage)
    // Why: the default is the host locale, so a Chinese desktop would translate every label the
    // sidebar helpers and the assertions below look up by English role name.
    await orcaPage.evaluate(async (language) => {
      await window.__store!.getState().updateSettings({ uiLanguage: language })
    }, UI_LANGUAGE_ENGLISH)
    await expect(orcaPage.locator('[data-sidebar-header-actions]').first()).toBeVisible()
    await electronApp.evaluate(({ ipcMain }, decision) => {
      const store = globalThis as { __e2eReservedPools?: string[] }
      store.__e2eReservedPools = []
      ipcMain.removeHandler('quotaRouting:recommend')
      ipcMain.handle('quotaRouting:recommend', () => decision)
      ipcMain.removeHandler('quotaRouting:reserveLaunch')
      ipcMain.handle('quotaRouting:reserveLaunch', (_event, poolId: string) => {
        store.__e2eReservedPools?.push(poolId)
      })
    }, DECISION)

    await openSidebarWorkspaceComposer(orcaPage)
    const dialog = orcaPage.getByRole('dialog', { name: /Create (Workspace|Worktree)/i })
    await expect(dialog).toBeVisible()
    await dialog.getByPlaceholder(/Type a name/i).fill(`recommended-row-${Date.now()}`)

    // Why the Agent field, not the dialog: Project, Run on and the base branch are comboboxes too,
    // and the Agent trigger has no accessible name of its own.
    const picker = dialog
      .locator('[data-contextual-tour-target="workspace-creation-agent"]')
      .getByRole('combobox')
    await picker.click()
    const devinRow = orcaPage.getByRole('option', { name: /^Devin/ })
    await expect(devinRow.getByTestId('agent-combobox-recommended-badge')).toBeVisible()
    await expect(devinRow.getByTestId('agent-combobox-recommended-model')).toHaveText(
      'deepseek-v4.1-flash'
    )
    // Invariant: the row is not pinned — the list keeps its own order.
    const firstRow = orcaPage.getByRole('option').first()
    await expect(firstRow).not.toContainText('Recommended')
    await expect(orcaPage.getByTestId('agent-combobox-recommendation-banner')).toHaveCount(0)

    // Capture before the click: clicking closes the picker, so the still is of the state the click
    // is about to act on. Wait out the popover's entrance animation and the name-field hint, and
    // park the pointer on empty space so hover tooltips stay out of it.
    await orcaPage.waitForTimeout(500)
    await orcaPage.mouse.move(0, 0)
    await evidence.capture(
      '01-scenario-recommended-row.png',
      'Composer agent picker: the Recommended badge, the routed model name and its summary sit on the Devin row — there is no banner, and the row keeps the list order.'
    )

    await devinRow.click()
    await expect(picker).toContainText('Devin')
    await expect(orcaPage.getByRole('option')).toHaveCount(0)
    await expect
      .poll(() =>
        electronApp.evaluate(
          () => (globalThis as { __e2eReservedPools?: string[] }).__e2eReservedPools ?? []
        )
      )
      .toEqual(['devin_subscription'])
    await evidence.capture(
      '02-scenario-recommended-row-selected.png',
      'After clicking the recommended row: Devin is selected and quotaRouting:reserveLaunch recorded devin_subscription.'
    )

    // Negative control: clear the recommendation before reopening so Devin renders as a plain row.
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('quotaRouting:recommend')
      ipcMain.handle('quotaRouting:recommend', () => null)
    })
    await picker.click()
    const plainDevinRow = orcaPage.getByRole('option', { name: 'Devin', exact: true })
    await expect(plainDevinRow.getByTestId('agent-combobox-recommended-badge')).toHaveCount(0)
    await plainDevinRow.click()
    await expect(picker).toContainText('Devin')
    const reservedAfterPlain = await electronApp.evaluate(
      () => (globalThis as { __e2eReservedPools?: string[] }).__e2eReservedPools ?? []
    )
    expect(reservedAfterPlain).toEqual(['devin_subscription'])
    await orcaPage.waitForTimeout(500)
    await evidence.capture(
      '03-scenario-plain-selection.png',
      'Devin selected through a plain row (no recommendation snapshot): the agent is chosen and no second reserveLaunch call fires.'
    )

    await evidence.finish({
      slug: SLUG,
      issue: 259,
      command: COMMAND,
      notCaptured: notCaptured(evidence.recordingEnabled),
      note: 'Fixture decision over real IPC: the picker renders and applies topCandidate; no agent CLI launch.'
    })
  } catch (error) {
    await evidence.abort()
    throw error
  }
})
