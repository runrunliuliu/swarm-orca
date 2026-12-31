import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { openCenter } from './helpers/auto-evolve-sidebar'
import { expect, test } from './helpers/orca-app'

// Issue #783: real-Electron evidence for the morning-report cockpit
// (design-21). The backend stub serves a three-project snapshot whose report
// entries carry structured `cockpit` stats: swarm-orca has failures + an
// overdue wait (anomaly band), autofa is healthy (anomaly hidden under the
// single-project filter), em-discovery has n=0 samples (— degradation).
// DOM assertions prove each state; CDP screenshots are the review artifact.
const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'ae-cockpit-e2e-'))
const STATE_DIR = path.join(fixtureDir, 'state')
const STUB_PATH = path.join(fixtureDir, 'center-stub.py')

const STUB_SOURCE = String.raw`
import json, sys, time

now = int(time.time() * 1000)
MIN = 60_000
HOUR = 60 * MIN
DAY = 24 * HOUR

def win(delivered, merged, ended, failed, cancelled, takeover, zero, assisted, unknown, leads):
    return {
        'delivered': delivered, 'merged': merged, 'ended': ended,
        'failed': failed, 'cancelled': cancelled, 'takeover': takeover,
        'zeroTouch': zero, 'assisted': assisted, 'unknownTouch': unknown,
        'leadTimes': leads,
    }

def day(delivered, ended, failed, zero, p50):
    return {
        'delivered': delivered, 'ended': ended, 'failed': failed,
        'zeroTouch': zero,
        'lead': {'p50Ms': p50, 'meanMs': p50, 'p90Ms': p50 * 2 if p50 else None, 'n': 1 if p50 else 0},
    }

def cockpit(day_w, week_w, daily, failures, attention):
    return {
        'generatedAt': now - 3 * HOUR,
        'day': day_w, 'week': week_w, 'daily': daily,
        'topFailures': failures, 'attention': attention,
    }

LEADS_SWARM = [1_800_000, 3_600_000, 5_400_000, 7_200_000]
DAILY_SWARM = [day(0, 1, 0, 0, None)] + [
    day(1, 2, 0, 1, 3_600_000), day(2, 3, 1, 2, 4_200_000),
    day(1, 2, 0, 1, 3_300_000), day(2, 4, 1, 2, 5_000_000),
    day(0, 1, 0, 0, None), day(1, 2, 1, 0, 6_000_000),
]

SWARM = cockpit(
    win(3, 3, 8, 3, 0, 1, 2, 1, 0, LEADS_SWARM),
    win(14, 13, 40, 5, 1, 2, 10, 3, 1,
        [1_800_000, 3_600_000, 5_400_000, 7_200_000, 9_000_000,
         2_400_000, 4_800_000, 6_000_000]),
    DAILY_SWARM,
    [
        {'code': 'pytest_timeout', 'count': 2, 'issue': 771, 'taskKey': 'swarm-orca|t-771'},
        {'code': 'snapshot_diff', 'count': 1, 'issue': 772, 'taskKey': 'swarm-orca|t-772'},
    ],
    {'count': 2, 'longestWaitMs': 26 * HOUR, 'overdueCount': 1,
     'overdue': [{'taskKey': 'swarm-orca|t-769', 'issue': 769, 'waitedMs': 20 * HOUR}]},
)

AUTOFA = cockpit(
    win(4, 4, 10, 0, 0, 0, 3, 1, 0, [2_400_000, 3_000_000, 3_600_000]),
    win(18, 18, 60, 1, 0, 0, 14, 3, 1,
        [2_400_000, 3_000_000, 3_600_000, 4_200_000]),
    [day(d, d + 2, 0, max(0, d - 1), 3_000_000) for d in (1, 2, 3, 2, 3, 4, 3)],
    [],
    {'count': 0, 'longestWaitMs': None, 'overdueCount': 0, 'overdue': []},
)

EMPTY_DAY = {'delivered': 0, 'ended': 0, 'failed': 0, 'zeroTouch': 0,
             'lead': {'p50Ms': None, 'meanMs': None, 'p90Ms': None, 'n': 0}}
EM = cockpit(
    win(0, 0, 0, 0, 0, 0, 0, 0, 0, []),
    win(0, 0, 0, 0, 0, 0, 0, 0, 0, []),
    [dict(EMPTY_DAY) for _ in range(7)],
    [],
    {'count': 0, 'longestWaitMs': None, 'overdueCount': 0, 'overdue': []},
)

REPORT = {
    'generatedAt': now - 3 * HOUR,
    'reports': [
        {'repo': 'swarm-orca', 'project': 'swarm-orca', 'cockpit': SWARM,
         'markdown': (
            '#### Auto Evolve morning report — swarm-orca\n\n'
            '- Delivered \x603\x60 tasks; failure rate \x6037%\x60 (3/8)\n'
            '- Awaiting review: \x601\x60 pull request; Decisions needed: \x602\x60\n\n'
            '| Repo | Delivered | Failed | Zero-touch |\n'
            '| --- | --- | --- | --- |\n'
            '| swarm-orca | 3 | 3 | 67% |\n'
         )},
        {'repo': 'autofa', 'project': 'AutoFA', 'cockpit': AUTOFA,
         'markdown': (
            '#### Auto Evolve morning report — AutoFA\n\n'
            '- Delivered \x604\x60 tasks; failure rate \x600%\x60 (0/10)\n\n'
            '| Repo | Delivered | Failed | Zero-touch |\n'
            '| --- | --- | --- | --- |\n'
            '| autofa | 4 | 0 | 75% |\n'
         )},
        {'repo': 'em-discovery', 'project': 'em-discovery-agent', 'cockpit': EM,
         'markdown': (
            '#### Auto Evolve morning report — em-discovery-agent\n\n'
            '- No attempts ended in the window\n'
         )},
    ],
}

RUNS = [
    {'repo': 'swarm-orca', 'project': 'swarm-orca', 'startsUsed': 3,
     'maxStarts': 10, 'deadlineAt': now + 3 * DAY, 'paused': False},
    {'repo': 'autofa', 'project': 'AutoFA', 'startsUsed': 5,
     'maxStarts': 10, 'deadlineAt': now + 1 * DAY + 6 * HOUR, 'paused': False},
    {'repo': 'em-discovery', 'project': 'em-discovery-agent', 'startsUsed': 2,
     'maxStarts': 4, 'deadlineAt': now + 12 * HOUR, 'paused': True},
]
DECISION = {
    'key': 'release-train-freeze',
    'question': 'Freeze releases until the migration proof lands?',
    'options': ['freeze', 'continue'],
    'validUntil': now + 2 * DAY,
    'type': 'delivery',
    'impact': 'Blocks unattended merges for affected projects',
    'recommended': 'freeze',
    'comparison': {
        'freeze': {'benefit': 'Safer ordering', 'cost': 'Slower delivery', 'risk': 'Low'},
        'continue': {'benefit': 'Keeps velocity', 'cost': 'Ordering drift', 'risk': 'Medium'},
    },
    'consequence': 'Applies to the next auto-evolve tick',
    'evidence': 'Two repos share the release train',
    'rollback': 'Choose continue on the next decision',
    'reversibility': 'reversible',
}

ITEMS = [
    {'id': 'decision-swarm', 'repo': 'swarm-orca', 'project': 'swarm-orca',
     'issue': 769, 'title': 'Release train ordering for shared migration',
     'state': 'NeedsDecision', 'kind': 'decision',
     'reason': 'Waiting for release-scope decision',
     'decision': DECISION,
     'head': 'bb93224d7260',
     'baselineOk': True, 'authorizationOk': True, 'budgetOk': True,
     'poolId': 'pool-swarm', 'agent': 'devin', 'modelId': 'swe-2-flash',
     'startedAt': now - 3 * HOUR, 'activityAt': now - 30 * MIN,
     'durationMs': 51 * MIN * 1000, 'interventions': 1},
]
HEALTH = {
    'generatedAt': now - 60 * 1000,
    'launch': {'configured': True, 'allowedAgents': ['devin'], 'startupAgent': 'devin'},
    'projects': [
        {'repo': 'swarm-orca', 'project': 'swarm-orca', 'schedulerPresent': True,
         'heldSlots': 1, 'activeClaims': 1, 'stops': 0},
        {'repo': 'autofa', 'project': 'AutoFA', 'schedulerPresent': True,
         'heldSlots': 1, 'activeClaims': 1, 'stops': 0},
        {'repo': 'em-discovery', 'project': 'em-discovery-agent', 'schedulerPresent': True,
         'heldSlots': 0, 'activeClaims': 0, 'stops': 1},
    ],
}

print(json.dumps({
    'runs': RUNS,
    'stops': [],
    'items': ITEMS,
    'policies': [],
    'report': REPORT,
    'health': HEALTH,
}))
`

writeFileSync(STUB_PATH, STUB_SOURCE)

test.use({
  orcaAppExtraEnv: {
    ORCA_AUTO_EVOLVE_CENTER: STUB_PATH,
    ORCA_AUTO_EVOLVE_STATE_DIRS: STATE_DIR,
    ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
  }
})

async function screenshot(
  orcaPage: Page,
  testInfo: TestInfo,
  name: string
): Promise<void> {
  // Hidden renderers throttle undrawn frames to ~1fps, so a capture taken
  // right after a DOM change can return the previous frame (day/week shots
  // came out byte-identical). Wait past one frame interval before capturing.
  await orcaPage.waitForTimeout(1200)
  const screenshotPath = testInfo.outputPath(name)
  await orcaPage.screenshot({ path: screenshotPath, type: 'png' })
  await testInfo.attach(name, { path: screenshotPath, contentType: 'image/png' })
}

test.afterAll(() => {
  if (process.env.ORCA_E2E_KEEP_FIXTURES !== '1') {
    rmSync(fixtureDir, { recursive: true, force: true })
  }
})

test('morning-report cockpit screenshots', async ({ orcaPage }, testInfo) => {
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettings({ uiLanguage: 'en' })
  )
  await openCenter(orcaPage)

  // 1. Collapsed report bar: cockpit summary + Needs-you longest wait.
  const reportBar = orcaPage.getByTestId('auto-evolve-report-bar')
  await expect(reportBar).toContainText(/Throughput 7\/24h/)
  await expect(reportBar).toContainText(/failure 17% \(3\/18\)/)
  await expect(orcaPage.getByText(/longest wait/).first()).toBeVisible()
  await screenshot(orcaPage, testInfo, '01-scenario-collapsed-summary.png')

  // 2. Expanded, 24h vs 7d: KPIs, sparklines, anomaly band, per-project table.
  await reportBar.click()
  const cockpit = orcaPage.getByTestId('auto-evolve-cockpit')
  await expect(cockpit).toBeVisible()
  // The toggle row sits at the top of a max-h-80 inner scroller;
  // elementFromPoint misses the buttons under headless CDP (verified:
  // checkVisibility=true, enabled, yet the hit list tops out at
  // DIV.ae-cockpit), so clicks go through dispatchEvent — a real DOM click
  // that still drives the React onClick handler.
  const clickToggle = async (name: string): Promise<void> => {
    await cockpit.getByRole('button', { name }).dispatchEvent('click')
  }
  // Frame every cockpit shot at the top of the window viewport
  // (toBeVisible ignores viewport intersection, so DOM assertions alone
  // never proved the cockpit was on screen). The cockpit now expands
  // naturally in the Overview scroll; only the Markdown list below it is
  // bounded.
  const scrollCockpitTop = async (): Promise<void> => {
    await cockpit.evaluate((el) => el.scrollIntoView({ block: 'start' }))
  }
  await expect(cockpit.getByText('Issue throughput')).toBeVisible()
  await expect(cockpit.getByText('Task failure rate')).toBeVisible()
  await expect(cockpit.getByText('First-pass rate (Zero-touch)')).toBeVisible()
  await expect(cockpit.getByText('Delivery lead time')).toBeVisible()
  await expect(cockpit.locator('[data-testid="cockpit-sparkline"]')).toHaveCount(4)
  const anomaly = orcaPage.getByTestId('auto-evolve-cockpit-anomaly')
  await expect(anomaly).toBeVisible()
  await expect(anomaly.getByText('pytest_timeout')).toBeVisible()
  await expect(anomaly.getByText('snapshot_diff')).toBeVisible()
  await expect(anomaly.getByText(/wait >12h/)).toBeVisible()
  const table = cockpit.locator('.ae-cockpit-table')
  await expect(table.getByText('swarm-orca').first()).toBeVisible()
  await expect(table.getByText('AutoFA')).toBeVisible()
  await expect(table.getByText('em-discovery-agent')).toBeVisible()
  // n=0 degradation: the empty project renders dashes, not guessed numbers.
  await expect(table.getByText('—').first()).toBeVisible()
  // Morning-report Markdown still renders below the cockpit.
  await expect(cockpit.locator('..').getByText(/morning report — swarm-orca/)).toBeVisible()
  // 24h mode footnote carries the 7d baseline total (en renders the inline
  // translate() fallback, which says "daily avg").
  await expect(cockpit.getByText('7d total 32 · daily avg 4.6')).toBeVisible()
  await scrollCockpitTop()
  await screenshot(orcaPage, testInfo, '02-scenario-expanded-24h-vs-7d.png')

  // 3. 7d summary toggle: week aggregates, deltas hidden.
  await clickToggle('7d summary')
  // Week mode flips primary/baseline: main value reads "/ 7d" and the footnote
  // switches to the 24h figure against the 7d daily average.
  await expect(cockpit.getByText('24h 7 · 7d daily avg 4.6')).toBeVisible()
  await scrollCockpitTop()
  await screenshot(orcaPage, testInfo, '03-scenario-expanded-7d-summary.png')
  await clickToggle('24h vs 7d')

  // 4. Single-project filter to the healthy project: anomaly band hidden.
  const switcherButton = orcaPage.getByRole('button', {
    name: 'Filter Auto Evolve by project'
  })
  await switcherButton.click()
  await orcaPage.getByRole('menuitem', { name: /AutoFA/ }).click()
  await expect(switcherButton).toHaveText(/AutoFA/)
  await expect(orcaPage.getByTestId('auto-evolve-cockpit')).toBeVisible()
  await expect(orcaPage.getByTestId('auto-evolve-cockpit-anomaly')).toHaveCount(0)
  await scrollCockpitTop()
  await screenshot(orcaPage, testInfo, '04-scenario-single-project-autofa.png')
})
