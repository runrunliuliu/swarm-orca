import type { Page } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'
import { captureEvidence } from './helpers/evidence-capture'
import {
  countCellsOverflowing,
  fitDetailPane,
  measuredBox,
  resizeWindowWidth
} from './helpers/runs-overview-layout'
import { waitForSessionReady } from './helpers/store'

/**
 * Issue #202, in the real renderer: the Overview in a narrow and a wide detail pane.
 *
 * This is a **renderer fixture**, not the composer-to-Runs flow. The app, the preload, the renderer,
 * the store and every CSS rule are real, but the four `orchestration.*` replies the Runs view reads
 * are synthetic and installed over `runtime:call` for this one window: no trial is launched, no
 * scheduler runs, and no host compose policy is read or faked. What it proves is layout — the boxes
 * the browser produced for the Overview, the member cards and the counts at two widths. What it
 * cannot prove is that a real trial's projections arrive, or that the production composer path
 * works; the existing `peer-composer-runs-board-ui.spec.ts` owns that path.
 *
 * Cards and records are synthetic fixtures, not a live trial's facts.
 */

const T = '2026-01-01T00:05:00.000Z'
const LAUNCH_ID = 'launch-layout-1'

const COUNTS = {
  peers: 2,
  runs: 1,
  worktrees: 2,
  workerLimit: 2,
  controllerLimit: 2,
  controllerCapacity: 2
}

const MEMBER_ONE = {
  memberId: 'peer-1',
  group: 'team',
  order: 0,
  slotId: 'slot-00',
  runId: 'run_layout_1',
  dispatchId: null,
  dispatchState: null,
  launch: null,
  controllerTerminal: 'term-controller-1',
  controllerPhase: 'running',
  worktree: '/srv/stub/worktrees/peer-1',
  worktreeSelector: 'path:/srv/stub/worktrees/peer-1',
  head: null,
  diffSha256: null,
  diff: {
    source: 'git',
    observedAt: T,
    filesChanged: 2,
    trackedFiles: 2,
    untrackedFiles: 0,
    insertions: 18,
    deletions: 4,
    binaryFiles: 0,
    files: [
      { path: 'eplb/custom_eplb.py', insertions: 14, deletions: 4 },
      { path: 'eplb/helpers.py', insertions: 4, deletions: 0 }
    ],
    truncated: false
  },
  usage: {
    final: false,
    coverage: 'unknown',
    state: 'unavailable',
    tokens: null,
    source: 'worker_usage_preserve',
    observedAt: null,
    gaps: ['usage_source_unavailable']
  },
  release: null,
  gaps: []
}

const MEMBER_TWO = {
  ...MEMBER_ONE,
  memberId: 'peer-2',
  order: 1,
  worktree: '/srv/stub/worktrees/peer-2',
  worktreeSelector: 'path:/srv/stub/worktrees/peer-2',
  diff: { ...MEMBER_ONE.diff, filesChanged: 1, insertions: 5, deletions: 9, files: [] },
  usage: null,
  gaps: [{ code: 'worker_stop_unproven', memberId: 'peer-2' }]
}

const ACTIVITY = [
  ['slot.started', 'running', 'peer-1'],
  ['worker.dispatched', 'running', 'peer-1'],
  ['worker.dispatch_confirmed', 'running', 'peer-2'],
  ['submission.accepted', 'collecting', 'peer-1'],
  ['evaluation.finished', 'collecting', 'peer-1'],
  ['controller.quiescent', 'stopping', null]
].map(([event, state, memberId], index) => ({
  seq: index + 1,
  observedAt: new Date(Date.parse(T) + index * 60_000).toISOString(),
  state,
  event,
  memberId,
  slotId: 'slot-00',
  reason: null
}))

const SUBMISSIONS = [
  {
    submissionId: 'sub-layout-1',
    memberId: 'peer-1',
    requestId: 'req-1',
    state: 'finished',
    acceptedAt: '2026-01-01T00:03:00.000Z',
    finishedAt: '2026-01-01T00:04:00.000Z',
    outcome: 'valid',
    score: 1.5,
    reason: null,
    candidateSha256: 'a'.repeat(64),
    eligible: true,
    late: false
  },
  {
    submissionId: 'sub-layout-2',
    memberId: 'peer-2',
    requestId: 'req-2',
    state: 'finished',
    acceptedAt: '2026-01-01T00:03:30.000Z',
    finishedAt: '2026-01-01T00:05:30.000Z',
    outcome: 'valid',
    score: 2.5,
    reason: null,
    candidateSha256: 'b'.repeat(64),
    eligible: true,
    late: false
  }
]

/** The four replies the Runs view reads. Everything here is synthetic. */
function runtimeReplies(): Record<string, unknown> {
  return {
    'orchestration.runList': { runs: [], nextCursor: null },
    'orchestration.workerList': {
      workers: [],
      counts: {},
      page: { limit: 50, total: 0, hasMore: false, nextCursor: null }
    },
    'orchestration.peerList': {
      schemaVersion: 1,
      launches: [
        {
          launchId: LAUNCH_ID,
          planSha256: 'a'.repeat(64),
          trialId: 'e2e-layout-trial',
          state: 'accepted',
          counts: COUNTS,
          boardEnabled: true,
          evaluator: 'mls-bench',
          createdAt: T,
          updatedAt: T
        }
      ],
      nextCursor: null
    },
    'orchestration.peerStatus': {
      schemaVersion: 1,
      launchId: LAUNCH_ID,
      state: 'running',
      planSha256: 'a'.repeat(64),
      projection: {
        launch: { state: 'accepted', source: 'native_bridge', observedAt: T },
        scheduler: { state: 'running', source: 'native_process', observedAt: T },
        stop: { state: 'none', source: 'native_bridge', observedAt: null },
        trial: { state: 'running', source: 'runner_journal', observedAt: T }
      },
      counts: { ...COUNTS, source: 'plan', observedAt: T },
      overview: {
        schemaVersion: 1,
        members: [MEMBER_ONE, MEMBER_TWO],
        membersObservedAt: T,
        activity: {
          source: 'runner_journal',
          records: ACTIVITY,
          totalRecords: ACTIVITY.length,
          truncated: false
        },
        evaluation: {
          configured: true,
          source: 'runner_projection',
          observedAt: T,
          adapter: { adapter: 'mls-bench', version: 1, configSha256: 'b'.repeat(64) },
          rule: { direction: 'maximize', tieBreak: ['earliestAccepted', 'candidateSha256'] },
          submissions: SUBMISSIONS,
          counts: { submissions: 2, finished: 2, eligible: 2 },
          best: {
            submissionId: 'sub-layout-2',
            memberId: 'peer-2',
            score: 2.5,
            source: 'declared_rule'
          },
          perMember: [],
          selection: null,
          hidden: { recorded: false },
          gaps: []
        },
        gaps: []
      },
      gaps: []
    }
  }
}

/**
 * Answer those four methods from the main process and leave every other `runtime:call` failing
 * closed. This is test configuration for one isolated window, not a product seam: nothing here
 * writes a policy, a launch record or a projection file.
 */
async function installRuntimeReplies(
  app: Parameters<typeof fitDetailPane>[0],
  replies: Record<string, unknown>
): Promise<void> {
  await app.evaluate(({ ipcMain }, fixtures) => {
    ipcMain.removeHandler('runtime:call')
    ipcMain.handle('runtime:call', (_event, args: { method?: string }) => {
      const result = args?.method ? fixtures[args.method] : undefined
      if (result !== undefined) {
        return { ok: true, result }
      }
      return {
        ok: false,
        error: {
          code: 'unsupported',
          message: `the layout fixture does not answer ${String(args?.method)}`
        }
      }
    })
  }, replies)
}

async function openRunsPage(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__store!.getState().openRunsPage()
  })
}

test('Overview lays out in a narrow and a wide detail pane (#202)', async ({
  electronApp,
  orcaPage
}) => {
  test.setTimeout(180_000)
  // The default fixture seeds a repo and opens a workspace; that shell (its sidebars) is what makes
  // the detail pane narrower than the viewport, so it is part of the condition under test.
  await waitForSessionReady(orcaPage)
  await expect
    .poll(async () => orcaPage.evaluate(() => Boolean(window.__store)), { timeout: 30_000 })
    .toBe(true)

  const startingBounds = await electronApp.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    return window ? window.getBounds() : null
  })

  await installRuntimeReplies(electronApp, runtimeReplies())
  await openRunsPage(orcaPage)

  // #204: below 46rem the pane is master-detail, so the detail has to be opened before it can be
  // measured. Stay put when it is already showing (the wide case, or a previous narrow measurement).
  const ensureTrialDetail = async (): Promise<void> => {
    if (await orcaPage.locator('[data-runs-detail-pane]').isVisible()) {
      return
    }
    await orcaPage.locator('[data-peer-trial-entry]').first().click()
  }

  const overview = orcaPage.locator('[data-peer-overview]')
  await expect(overview).toContainText('Peer workers (2)', { timeout: 60_000 })
  await expect(orcaPage.locator('[data-peer-member="peer-1"]')).toContainText('2 files · +18 · −4')
  await expect(orcaPage.locator('[data-peer-activity-seq]').first()).toBeVisible()
  await expect(orcaPage.locator('[data-peer-evaluation-best]')).toContainText('sub-layout-2')

  // Case 1 — the bug's own shape: the *viewport* is still >= `lg` (1024) while the detail pane is
  // narrower than the 17rem rail plus a usable members column. The old `lg:` rule would still fire
  // here and put the rail beside a collapsed first track; the container query must move it below.
  // The window is tall (2200px) so the screenshot holds the members *and* the rail below them.
  const TALL_WINDOW = 2200
  const lgPaneWidth = await fitDetailPane(electronApp, orcaPage, 400, TALL_WINDOW)
  await ensureTrialDetail()
  const lgViewportWidth = await orcaPage.evaluate(() => window.innerWidth)
  console.log(`[#202] lg-active pane=${lgPaneWidth} viewport=${lgViewportWidth}`)
  // This is the condition that makes the check meaningful: a viewport-only rule would have fired.
  expect(lgViewportWidth).toBeGreaterThanOrEqual(1024)
  await orcaPage.locator('[data-peer-member="peer-1"]').scrollIntoViewIfNeeded()
  const lgCard = await measuredBox(orcaPage.locator('[data-peer-member="peer-1"]'))
  const lgSecondCard = await measuredBox(orcaPage.locator('[data-peer-member="peer-2"]'))
  const lgRail = await measuredBox(orcaPage.locator('[data-peer-activity-rail]'))
  const lgWorkersHeading = await measuredBox(overview.locator('h3').first())
  const lgActivityHeading = await measuredBox(orcaPage.locator('[data-peer-activity-rail] h3'))
  expect(lgCard.width).toBeGreaterThan(150)
  // One card per row (members area < 30rem) — the old `md:grid-cols-2` would have paired them.
  expect(lgSecondCard.y).toBeGreaterThan(lgCard.y + lgCard.height - 2)
  // The rail is below the members, not beside a zero-width first track.
  expect(lgRail.y).toBeGreaterThanOrEqual(lgCard.y + lgCard.height)
  expect(lgActivityHeading.y).toBeGreaterThan(lgWorkersHeading.y + lgWorkersHeading.height)
  expect(await orcaPage.locator('[data-peer-trial-panel] dl > div').count()).toBeGreaterThan(0)
  expect(await countCellsOverflowing(orcaPage)).toBe(0)
  const lgCapture = await captureEvidence({
    page: orcaPage,
    name: '01-lg-active-narrow-overview.png'
  })

  // Case 2 — the narrow pane the second commit fixed: at ~300px the five-column evaluation
  // table's min-content (306px) used to widen the implicit `auto` track, so the card overflowed by
  // ~6px. The card must now stay inside the pane and the table scroll inside its own wrapper.
  //
  // #204 makes the pane width non-monotonic in the window width (the master-detail switch hands the
  // whole page to the detail below `46rem`), so `fitDetailPane`'s target-seeking loop can settle on
  // the side-by-side layout above `34rem` and then assert the wrong arrangement. Fix the window
  // width instead, and assert the narrow-pane precondition before asserting the layout.
  const NARROW_WINDOW = 1000
  const measurePane = (): Promise<number> =>
    overview.evaluate((node) => Math.round(node.getBoundingClientRect().width))
  await resizeWindowWidth(electronApp, NARROW_WINDOW, TALL_WINDOW)
  await expect
    .poll(() => orcaPage.evaluate(() => window.innerWidth), { timeout: 10_000 })
    .toBe(NARROW_WINDOW)
  await ensureTrialDetail()
  // The rail only belongs below the members when the detail pane itself is under `34rem`.
  await expect.poll(measurePane, { timeout: 10_000 }).toBeLessThan(544)
  const narrowWidth = await measurePane()
  expect(narrowWidth).toBeLessThan(544)
  await orcaPage.locator('[data-peer-member="peer-1"]').scrollIntoViewIfNeeded()
  const narrowOverviewBox = await measuredBox(overview)
  const narrowCard = await measuredBox(orcaPage.locator('[data-peer-member="peer-1"]'))
  const narrowSecondCard = await measuredBox(orcaPage.locator('[data-peer-member="peer-2"]'))
  const narrowRail = await measuredBox(orcaPage.locator('[data-peer-activity-rail]'))
  console.log(
    `[#202] very-narrow pane=${narrowWidth} overview=${JSON.stringify(narrowOverviewBox)} ` +
      `card=${JSON.stringify(narrowCard)} rail=${JSON.stringify(narrowRail)}`
  )
  expect(narrowCard.width).toBeGreaterThan(150)
  // The card stays inside the pane: an overflowing card is the same defect the issue reported.
  expect(narrowCard.x + narrowCard.width).toBeLessThanOrEqual(
    narrowOverviewBox.x + narrowOverviewBox.width + 1
  )
  expect(narrowSecondCard.y).toBeGreaterThan(narrowCard.y + narrowCard.height - 2)
  expect(narrowRail.y).toBeGreaterThanOrEqual(narrowCard.y + narrowCard.height)
  expect(await countCellsOverflowing(orcaPage)).toBe(0)

  const stopButton = orcaPage.locator('[data-peer-trial-stop="request"]')
  await stopButton.scrollIntoViewIfNeeded()
  const stopBox = await measuredBox(stopButton)
  expect(stopBox.width).toBeGreaterThan(40)
  const hitStop = await orcaPage.evaluate(
    ({ x, y }) =>
      document
        .elementFromPoint(x, y)
        ?.closest('[data-peer-trial-stop]')
        ?.getAttribute('data-peer-trial-stop') ?? null,
    { x: stopBox.x + stopBox.width / 2, y: stopBox.y + stopBox.height / 2 }
  )
  expect(hitStop).toBe('request')

  // The frame has to contain both regions: the rail's bottom edge is inside the viewport.
  const narrowRailBottom = await orcaPage.evaluate(
    () => document.querySelector('[data-peer-activity-rail]')?.getBoundingClientRect().bottom ?? -1
  )
  const narrowViewportHeight = await orcaPage.evaluate(() => window.innerHeight)
  console.log(
    `[#202] very-narrow railBottom=${Math.round(narrowRailBottom)} viewport=${narrowViewportHeight}`
  )
  expect(narrowRailBottom).toBeLessThanOrEqual(narrowViewportHeight)

  const narrowCapture = await captureEvidence({
    page: orcaPage,
    name: '02-very-narrow-overview.png'
  })

  // Case 3 — wide: the two regions sit side by side and the member cards pair up.
  // The side-by-side content is short, so the wide frame stays a normal window height.
  const wideWidth = await fitDetailPane(electronApp, orcaPage, 900, 1000)
  const wideCard = await measuredBox(orcaPage.locator('[data-peer-member="peer-1"]'))
  const wideSecondCard = await measuredBox(orcaPage.locator('[data-peer-member="peer-2"]'))
  const wideRail = await measuredBox(orcaPage.locator('[data-peer-activity-rail]'))

  expect(wideWidth).toBeGreaterThan(narrowWidth)
  expect(wideRail.x).toBeGreaterThanOrEqual(wideCard.x + wideCard.width)
  expect(wideRail.y).toBeLessThan(wideCard.y + wideCard.height)
  expect(Math.abs(wideSecondCard.y - wideCard.y)).toBeLessThan(2)
  expect(wideSecondCard.x).toBeGreaterThan(wideCard.x + wideCard.width - 2)
  expect(await countCellsOverflowing(orcaPage)).toBe(0)

  const wideCapture = await captureEvidence({
    page: orcaPage,
    name: '03-wide-overview.png'
  })

  if (startingBounds) {
    await resizeWindowWidth(electronApp, startingBounds.width, startingBounds.height)
  }

  // Print the measured widths so the report carries numbers, not just screenshots.
  test
    .info()
    .annotations.push(
      {
        type: 'measured',
        description:
          `lg-active pane ${lgPaneWidth}px at viewport ${lgViewportWidth}px, ` +
          `very-narrow pane ${narrowWidth}px, wide pane ${wideWidth}px`
      },
      { type: 'capture', description: lgCapture.screenshotPath ?? 'lg-active capture skipped' },
      { type: 'capture', description: narrowCapture.screenshotPath ?? 'narrow capture skipped' },
      { type: 'capture', description: wideCapture.screenshotPath ?? 'wide capture skipped' }
    )
  console.log(
    `[#202] lgActive=${lgPaneWidth}px@${lgViewportWidth} narrow=${narrowWidth}px ` +
      `card=${Math.round(narrowCard.width)}px wide=${wideWidth}px ` +
      `captures=${lgCapture.screenshotPath ?? 'none'},` +
      `${narrowCapture.screenshotPath ?? 'none'},${wideCapture.screenshotPath ?? 'none'}`
  )
})
