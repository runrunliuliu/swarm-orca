import type {
  AgentCandidateConfig,
  PoolRuntimeSnapshot,
  QuotaPoolConfig,
  QuotaRoutingStatus
} from '../../src/shared/agent-quota-routing-types'
import { rankCandidates } from '../../src/shared/agent-quota-ranker'
import { UI_LANGUAGE_ENGLISH } from '../../src/shared/ui-language'
import { expect, test } from './helpers/orca-app'
import { startScenarioEvidence } from './helpers/evidence-capture'
import { waitForSessionReady } from './helpers/store'

/**
 * Issue #263, in the real renderer: the redesigned Quota Routing page renders the quota
 * observation that actually exists per pool (live windows, soft budget, cooldown-only), lists the
 * agents bound to each pool, and ranks candidates for the selected task tier.
 *
 * What is real: the renderer, the preload bridge, the main-process `quotaRouting:getStatus`,
 * `quotaRouting:recommend` and `quotaRouting:setPoolCooldown` handlers. What is stubbed is the
 * remote end of that IPC — the installed quota-routing service, which normally reads the host's
 * private routing config — replaced with one fixed pool/candidate fixture. The recommendation is
 * not hand-written: the spec runs the shared ranker over that fixture, so the ordering, scores and
 * skip reasons on screen are the ones the product computes.
 *
 * Evidence uses the repository's B lane (`helpers/evidence-capture.ts`):
 *
 *   ORCA_CAPTURE_EVIDENCE=1 node node_modules/playwright/cli.js test \
 *     --config tests/playwright.config.ts --project electron-headless --workers=1 \
 *     tests/e2e/quota-routing-page-redesign.spec.ts
 *
 * Without `ORCA_CAPTURE_EVIDENCE` this is an ordinary A-lane test that leaves no files behind.
 */
const SLUG = 'quota-routing-page-redesign'
const COMMAND =
  'ORCA_CAPTURE_EVIDENCE=1 node node_modules/playwright/cli.js test --config tests/playwright.config.ts --project electron-headless --workers=1 tests/e2e/quota-routing-page-redesign.spec.ts'

// Why one clock captured right before IPC stubbing: reset countdowns and the cooldown banner must
// stay consistent between the snapshot the page renders and the assertion that reads it back,
// without drifting while Electron launches.
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const POOLS: QuotaPoolConfig[] = [
  {
    poolId: 'codex_primary',
    label: 'Codex Code Plan',
    kind: 'window',
    costTier: 'subscription',
    maxConcurrency: 3,
    defaultCooldownSec: 600
  },
  {
    poolId: 'antigravity',
    label: 'Antigravity Code Plan',
    kind: 'window',
    costTier: 'subscription',
    maxConcurrency: 2,
    defaultCooldownSec: 600
  },
  {
    poolId: 'devin_free',
    label: 'Devin Free Models',
    kind: 'rate_limit_only',
    costTier: 'free',
    maxConcurrency: 2,
    defaultCooldownSec: 600
  },
  {
    poolId: 'deepseek',
    label: 'DeepSeek Official API',
    kind: 'credits',
    costTier: 'credits',
    maxConcurrency: 4,
    defaultCooldownSec: 600,
    // Why 00:00–24:00 UTC: the chip has to be on screen whenever this spec runs, including 23:59
    // UTC, not only inside the host's real off-peak window.
    offPeakDiscount: { startUtc: '00:00', endUtc: '24:00', discountMultiplier: 0.5 }
  }
]

const CANDIDATES: AgentCandidateConfig[] = [
  {
    candidateId: 'codex:default',
    agent: 'codex',
    profile: 'default',
    modelId: 'gpt-5.4',
    poolId: 'codex_primary',
    enabled: true,
    allowedTaskTiers: ['light', 'standard', 'heavy'],
    taskAffinity: { standard: 100, heavy: 0 }
  },
  {
    candidateId: 'codex:fast',
    agent: 'codex',
    profile: 'fast',
    poolId: 'codex_primary',
    enabled: true,
    allowedTaskTiers: ['light', 'standard'],
    taskAffinity: { light: 100, standard: 60 }
  },
  {
    candidateId: 'antigravity:pro',
    agent: 'antigravity',
    profile: 'pro',
    poolId: 'antigravity',
    enabled: true,
    allowedTaskTiers: ['standard', 'heavy'],
    taskAffinity: { heavy: 100 }
  },
  {
    candidateId: 'antigravity:flash',
    agent: 'antigravity',
    profile: 'flash',
    poolId: 'antigravity',
    enabled: true,
    allowedTaskTiers: ['light', 'standard'],
    taskAffinity: { light: 80 }
  },
  {
    candidateId: 'devin:swe-2',
    agent: 'devin',
    profile: 'swe-2',
    poolId: 'devin_free',
    enabled: true,
    allowedTaskTiers: ['light', 'standard'],
    taskAffinity: { standard: 70 }
  },
  {
    candidateId: 'pi:deepseek-reasoner',
    agent: 'pi',
    profile: 'deepseek-reasoner',
    poolId: 'deepseek',
    enabled: true,
    allowedTaskTiers: ['standard', 'heavy'],
    taskAffinity: { standard: 80 }
  }
]

function buildFixtures(now: number): {
  status: QuotaRoutingStatus
  decisions: Record<'light' | 'standard' | 'heavy', ReturnType<typeof rankCandidates>>
} {
  const snapshots: Record<string, PoolRuntimeSnapshot> = {
    codex_primary: {
      poolId: 'codex_primary',
      observedAt: now,
      source: 'live_quota',
      isStale: false,
      primaryWindow: {
        usedPercent: 18,
        windowMinutes: 5 * 60,
        resetsAt: now + 3 * HOUR + 42 * MINUTE
      },
      secondaryWindow: {
        usedPercent: 34,
        windowMinutes: 7 * 24 * 60,
        resetsAt: now + 4 * DAY + 11 * HOUR
      },
      localBudgetUsedPercent: null,
      activeInFlight: 0,
      cooldownUntil: null,
      cooldownReason: null,
      recentErrorCount: 0
    },
    antigravity: {
      poolId: 'antigravity',
      observedAt: now,
      source: 'live_quota',
      isStale: false,
      primaryWindow: { usedPercent: 72, windowMinutes: 5 * 60, resetsAt: now + HOUR + 8 * MINUTE },
      secondaryWindow: null,
      localBudgetUsedPercent: null,
      activeInFlight: 0,
      cooldownUntil: null,
      cooldownReason: null,
      recentErrorCount: 0
    },
    devin_free: {
      poolId: 'devin_free',
      observedAt: now,
      source: 'cooldown_only',
      isStale: false,
      primaryWindow: null,
      secondaryWindow: null,
      localBudgetUsedPercent: null,
      activeInFlight: 0,
      cooldownUntil: now + 4 * MINUTE + 12_000,
      cooldownReason: 'rate_limit',
      recentErrorCount: 0
    },
    deepseek: {
      poolId: 'deepseek',
      observedAt: now,
      source: 'local_budget',
      isStale: false,
      primaryWindow: null,
      secondaryWindow: null,
      localBudgetUsedPercent: 26,
      localBudgetCostSource: 'estimated',
      activeInFlight: 0,
      cooldownUntil: null,
      cooldownReason: null,
      recentErrorCount: 0
    }
  }

  const status: QuotaRoutingStatus = {
    configPath: '/tmp/orca-e2e-user-data/agent-quota-routing.json',
    configLoaded: true,
    configError: null,
    poolCount: POOLS.length,
    candidateCount: CANDIDATES.length,
    pools: POOLS.map((config) => ({ config, snapshot: snapshots[config.poolId] })),
    candidates: CANDIDATES
  }

  const decisionFor = (taskTier: 'light' | 'standard' | 'heavy') =>
    rankCandidates({
      pools: POOLS,
      candidates: CANDIDATES,
      poolSnapshots: snapshots,
      taskTier,
      now,
      decisionId: `e2e-dec-${taskTier}`
    })

  return {
    status,
    decisions: {
      light: decisionFor('light'),
      standard: decisionFor('standard'),
      heavy: decisionFor('heavy')
    }
  }
}

function notCaptured(recordingEnabled: boolean): string[] {
  const gaps = [
    'The pool snapshots and routing config are a fixed fixture injected through the real IPC handlers, not the host service reading a private agent-quota-routing.json; ingestion and aggregation are covered by main/quota-routing unit tests.',
    'The page is opened through the store action, not by clicking the sidebar entry: the sidebar decides its visibility from the first getStatus call at mount, which happens before this spec can replace the handler. SidebarNav.test.tsx covers that entry.',
    'No cooldown mutation is asserted end to end: setPoolCooldown is stubbed to a fixed status, so the Clear cooldown button renders but the aggregator transition is covered by unit tests.',
    'Stills contain the fixture config path; they are local evidence and were not redacted.'
  ]
  if (!recordingEnabled) {
    gaps.push(
      'No clip: this run set ORCA_CAPTURE_EVIDENCE but not ORCA_E2E_EVIDENCE_RECORDING, so only stills were captured — an unobserved span, not a recording failure.'
    )
  }
  return gaps
}

test('the redesigned Quota Routing page shows quota water lines, pool agents and live ranking', async ({
  electronApp,
  orcaPage
}) => {
  test.setTimeout(180_000)
  const evidence = await startScenarioEvidence({ page: orcaPage, electronApp, slug: SLUG })

  try {
    await waitForSessionReady(orcaPage)
    // Why: the default is the host locale, so a Chinese desktop would translate every label these
    // assertions look up by English role name.
    await orcaPage.evaluate(async (language) => {
      await window.__store!.getState().updateSettings({ uiLanguage: language })
    }, UI_LANGUAGE_ENGLISH)
    await electronApp.evaluate(
      ({ ipcMain }, fixtures) => {
        ipcMain.removeHandler('quotaRouting:getStatus')
        ipcMain.handle('quotaRouting:getStatus', () => fixtures.status)
        ipcMain.removeHandler('quotaRouting:reloadConfig')
        ipcMain.handle('quotaRouting:reloadConfig', () => fixtures.status)
        ipcMain.removeHandler('quotaRouting:recommend')
        ipcMain.handle('quotaRouting:recommend', (_event, options?: { taskTier?: string }) => {
          const tier =
            options?.taskTier === 'light' || options?.taskTier === 'heavy'
              ? options.taskTier
              : 'standard'
          return fixtures.decisions[tier]
        })
        ipcMain.removeHandler('quotaRouting:setPoolCooldown')
        ipcMain.handle('quotaRouting:setPoolCooldown', () => true)
        ipcMain.removeHandler('quotaRouting:clearPoolCooldown')
        ipcMain.handle('quotaRouting:clearPoolCooldown', () => true)
      },
      buildFixtures(Date.now())
    )

    await orcaPage.evaluate(() => window.__store!.getState().openQuotaRoutingPage())
    const panel = orcaPage.getByTestId('quota-routing-panel')
    await expect(panel).toBeVisible()
    await expect(orcaPage.getByTestId('pool-card')).toHaveCount(4)

    // The overview is the aggregate the old page never showed: capacity, not just a count.
    await expect(orcaPage.getByTestId('pool-overview')).toContainText(
      '4 pools · 6 candidates · 0/11 launches in flight · 1 cooling down'
    )

    const codexCard = orcaPage.locator('[data-testid="pool-card"][data-pool-id="codex_primary"]')
    const antigravityCard = orcaPage.locator(
      '[data-testid="pool-card"][data-pool-id="antigravity"]'
    )
    const devinCard = orcaPage.locator('[data-testid="pool-card"][data-pool-id="devin_free"]')
    const deepseekCard = orcaPage.locator('[data-testid="pool-card"][data-pool-id="deepseek"]')

    // Live quota: both windows with their own bar and reset countdown.
    await expect(codexCard.getByRole('progressbar', { name: '5h' })).toHaveAttribute(
      'aria-valuenow',
      '18'
    )
    await expect(codexCard.getByRole('progressbar', { name: '7d' })).toHaveAttribute(
      'aria-valuenow',
      '34'
    )
    await expect(codexCard).toContainText('18% used · resets in 3h 42m')
    // A pool with only a primary window draws one row, not a fabricated empty second one.
    await expect(antigravityCard.getByRole('progressbar')).toHaveCount(1)
    await expect(antigravityCard).toContainText('72% used · resets in 1h 8m')

    // Cooldown-only and credits pools: no fake bar, the observation that exists instead.
    await expect(devinCard).toContainText(/Cooling down · \d+m left \(rate_limit\)/)
    await expect(devinCard).toContainText('Cooldown-only pool · no live quota API')
    await expect(devinCard.getByRole('progressbar')).toHaveCount(0)
    await expect(deepseekCard.getByText('Off-peak 50% off')).toBeVisible()
    await expect(deepseekCard).toContainText('Local budget · estimated')
    await expect(deepseekCard.getByRole('progressbar', { name: 'Local budget' })).toHaveAttribute(
      'aria-valuenow',
      '26'
    )

    // Agents are visible under their pool, with the tier support and the routing verdict.
    await expect(codexCard.getByText('Agents (2)')).toBeVisible()
    await expect(codexCard).toContainText('codex:default')
    await expect(codexCard).toContainText('gpt-5.4')
    await expect(
      codexCard.getByTestId('pool-agent-row').filter({ hasText: 'codex:default' })
    ).toContainText('Recommended')
    await expect(
      codexCard.getByTestId('pool-agent-row').filter({ hasText: 'codex:fast' })
    ).toContainText('Ready')
    // The cooling pool's agent carries the ranker's skip reason, not a bare "Ready".
    await expect(
      devinCard.getByTestId('pool-agent-row').filter({ hasText: 'devin:swe-2' })
    ).toContainText(/cooldown \d+m/)

    // Why: the workspace-board relocation hint is a 12 s force-open tooltip over the sidebar; the
    // stills are about the page, not about what else happened during launch.
    await expect(orcaPage.getByText('Workspace board moved to the bottom bar')).toHaveCount(0, {
      timeout: 20_000
    })
    await orcaPage.mouse.move(0, 0)
    await orcaPage.waitForTimeout(400)
    await evidence.capture(
      '01-scenario-pool-grid.png',
      'Quota Routing page: live routing preview on top, 4/6/0-of-11 overview, and two columns of pool cards — live windows, a cooldown-only pool and a credits pool with an active off-peak chip.'
    )
    await evidence.capture(
      '02-scenario-live-quota-card.png',
      'Codex Code Plan: both quota windows drawn with their own used percentage and reset countdown, plus the two agents bound to the pool.',
      { locator: codexCard }
    )
    await evidence.capture(
      '03-scenario-cooldown-card.png',
      'Devin Free Models: cooling-down banner with the remaining time and reason, no progress bar, and its agent reported with the ranker skip reason.',
      { locator: devinCard }
    )
    await evidence.capture(
      '04-scenario-budget-card.png',
      'DeepSeek Official API: local soft budget bar with the estimated cost source and the active off-peak discount chip.',
      { locator: deepseekCard }
    )

    // Tier switch re-ranks through the real IPC: the recommendation moves to the heavy-affinity agent.
    const preview = orcaPage.getByTestId('live-routing-preview')
    await expect(preview).toContainText('codex:default')
    await preview.getByRole('button', { name: 'Heavy' }).click()
    await expect(preview).toContainText('antigravity:pro')
    await expect(preview).toContainText('Score')

    // Expanded ranking: every candidate, including the one the pool cooldown skips.
    await preview.getByRole('button', { name: /All 6 candidates/ }).click()
    const table = orcaPage.getByTestId('candidate-ranking')
    await expect(table).toBeVisible()
    await expect(table.locator('tbody tr')).toHaveCount(6)
    await expect(table).toContainText('cooldown')
    await orcaPage.mouse.move(0, 0)
    await orcaPage.waitForTimeout(400)
    await evidence.capture(
      '05-scenario-heavy-ranking.png',
      'After switching to Heavy and expanding the ranking: the recommended candidate moved to antigravity:pro and all six candidates are listed with score and status.'
    )

    // Filter: the cooling pool is the only one left.
    await orcaPage.getByRole('button', { name: 'Cooling down 1' }).click()
    await expect(orcaPage.getByTestId('pool-card')).toHaveCount(1)
    await expect(devinCard).toBeVisible()
    await expect(codexCard).toHaveCount(0)
    await orcaPage.waitForTimeout(300)
    await evidence.capture(
      '06-scenario-filter-cooling.png',
      'Cooling-down filter: only the Devin Free Models card remains, so a full board can be narrowed to the pools that are actually blocked.'
    )

    // The redesign was reviewed against the dark mockup; the default theme is light, so capture it
    // once in the theme the design was drawn in.
    await orcaPage.getByRole('button', { name: 'All 4' }).click()
    await orcaPage.evaluate(async () => {
      await window.__store?.getState().updateSettings({ theme: 'dark' })
    })
    await expect(orcaPage.getByTestId('pool-card')).toHaveCount(4)
    await orcaPage.waitForTimeout(600)
    await evidence.capture(
      '07-scenario-dark-theme.png',
      'The same board in the dark theme the mockup was drawn in: identical structure, the token-mapped water lines and chips keep their meaning.'
    )

    await evidence.finish({
      slug: SLUG,
      issue: 263,
      command: COMMAND,
      notCaptured: notCaptured(evidence.recordingEnabled),
      note: 'Pool/candidate fixture over real IPC; ranking computed by the shared ranker, not hand-written.'
    })
  } catch (error) {
    await evidence.abort()
    throw error
  }
})
