import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { openCenter, openTasks } from './helpers/auto-evolve-sidebar'
import { expect, test } from './helpers/orca-app'
import { getGoldenStubAgentLaunchEnv } from './helpers/golden-stub-agent'
import { startRecording } from './helpers/sim-remote/recorder'

// The decision center backend is any executable the main process can run as
// `python3 -B <script> --state-dir <dir> --request <json>`; a stub lets the
// spec serve canned snapshots without standing up the real M2 ledgers.
const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'ae-center-e2e-'))
const STATE_DIR = path.join(fixtureDir, 'state')
const STUB_PATH = path.join(fixtureDir, 'center-stub.py')
// Where the golden stub agent writes its per-process report + raw stdin; the
// delivery test submits for real and reads the instruction back from disk.
const stubReportDir = path.join(fixtureDir, 'agent-reports')
mkdirSync(STATE_DIR, { recursive: true })

test.afterAll(() => {
  if (process.env.ORCA_E2E_KEEP_FIXTURES === '1') {
    return
  }
  rmSync(fixtureDir, { recursive: true, force: true })
})

const STUB_SOURCE = String.raw`
import json, os, sys, time

now = int(time.time() * 1000)
MIN = 60_000
HOUR = 60 * MIN
DAY = 24 * HOUR

def item(**kw):
    base = dict(
        id='', repo='swarm-orca', project='swarm-orca', issue=0, title='',
        state='Running', kind='notification', reason='', head='bb93224d7260',
        baselineOk=True, authorizationOk=True, budgetOk=True,
    )
    base.update(kw)
    return base

def cmp(benefit, cost, risk):
    return {'benefit': benefit, 'cost': cost, 'risk': risk}

DECISION = {
    'key': 'local-budget-reserve',
    'question': 'Raise the devin_free_models local budget reserve?',
    'options': ['keep 10%', 'raise to 20%'],
    'validUntil': now + 2 * DAY,
    'type': 'budget',
    'impact': 'Changes when unattended launches pause for quota',
    'recommended': 'keep 10%',
    'comparison': {
        'keep 10%': cmp('More headroom for parallel runs', 'Tighter safety margin', 'Low'),
        'raise to 20%': cmp('Safer against burst usage', 'Fewer concurrent launches', 'Low'),
    },
    'consequence': 'Applies to the next auto-evolve tick',
    'evidence': 'localBudgetUsedPercent observed at 24.7%',
    'rollback': 'Revoke the policy from the rail',
    'reversibility': 'reversible',
}

REVIEW = item(
    id='review-331', issue=331, title='Auto Evolve Center overview redesign',
    state='ReadyForReview', kind='review',
    reason='Validation passed; awaiting human review',
    poolId='devin_free_models', agent='devin', modelId='swe-2-flash-medium',
    startedAt=now - 42 * MIN, activityAt=now - 11 * MIN,
    durationMs=31 * MIN * 1000 + 12 * 1000, interventions=0,
    verificationCommand='pnpm run typecheck:web',
)

DECISION_A = item(
    id='decision-307', issue=307, title='Background launch drops startup prompt',
    state='NeedsDecision', kind='decision', reason='Waiting for scope decision',
    poolId='devin_free_models', agent='devin', modelId='swe-2-flash-medium',
    startedAt=now - 3 * HOUR, activityAt=now - 25 * MIN,
    durationMs=54 * MIN * 1000, interventions=1, decision=DECISION,
)
DECISION_B = item(
    id='decision-308', issue=308, title='Unattended args replace yolo defaults',
    state='NeedsDecision', kind='decision', reason='Waiting for scope decision',
    poolId='devin_free_models', agent='devin', modelId='swe-2-flash-medium',
    startedAt=now - 3 * HOUR, activityAt=now - 24 * MIN,
    durationMs=51 * MIN * 1000, interventions=1, decision=DECISION,
)

NOTIFICATIONS = [
    item(id='done-330', issue=330, title='Warm Devin model resolver for idle terminals',
         state='Accepted', merged=True, mergeCommit='cb0c3a64a4d6',
         mergePrUrl='https://github.com/runrunliuliu/swarm-orca/pull/330',
         reason='Merged to main · evidence archived',
         agent='devin', modelId='swe-2-flash-medium', poolId='devin_free_models',
         startedAt=now - 5 * HOUR, activityAt=now - 2 * HOUR,
         durationMs=22 * MIN, interventions=0),
    item(id='fail-329', issue=329, title='Scheduler rejects local_budget pools',
         state='Failed', reason='Verification failed: typecheck',
         agent='devin', modelId='swe-2-flash-medium', poolId='devin_free_models',
         startedAt=now - 6 * HOUR, activityAt=now - 4 * HOUR,
         durationMs=18 * MIN, interventions=2),
    item(id='run-332', issue=332, title='E2E screenshot verification spec',
         state='Validating', reason='Running verification suite',
         agent='devin', modelId='swe-2-flash-medium', poolId='devin_free_models',
         startedAt=now - 9 * MIN, activityAt=now - 2 * MIN,
         durationMs=7 * MIN, interventions=0),
    item(id='queue-333', issue=333, title='Auto Evolve Center UI merge',
         state='Eligible', reason='Queued behind in-flight limit',
         agent='devin', modelId='swe-2-flash-medium', poolId='devin_free_models',
         startedAt=None, activityAt=now - 40 * MIN, durationMs=None,
         interventions=0),
]

RUNS = [
    {'repo': 'swarm-orca', 'project': 'swarm-orca', 'startsUsed': 2, 'maxStarts': 5,
     'deadlineAt': now + 3 * DAY, 'paused': False},
    {'repo': 'swarm-skills', 'project': 'swarm-skills', 'startsUsed': 5, 'maxStarts': 5,
     'deadlineAt': now + 1 * DAY, 'paused': True},
]
STOPS = [
    {'repo': 'swarm-orca', 'project': 'swarm-orca', 'code': 'window_below_reserve',
     'scope': 'pool', 'target': 'devin_free_models',
     'reason': 'local budget remaining below reserve', 'triggeredAt': now - 30 * MIN},
]
POLICIES = [
    {'id': 'policy-1', 'version': 1, 'at': now - 2 * DAY, 'ids': ['decision-307'],
     'key': 'local-budget-reserve', 'question': DECISION['question'],
     'scope': 'project', 'choice': 'keep 10%', 'grants': ['auto_evolve'],
     'projects': ['swarm-orca'], 'expiresAt': now + 5 * DAY, 'revoked': False},
]
REPORT = {
    'generatedAt': now - 3 * HOUR,
    'reports': [{
        'repo': 'swarm-orca', 'project': 'swarm-orca',
        'markdown': (
            '#### Auto Evolve morning report\n\n'
            '- Delivered \x604\x60 tasks merged overnight with **75%** zero-touch\n'
            '- Awaiting review: \x601\x60 pull request; Decisions needed: \x601\x60\n'
            '- Pool \x60devin_free_models\x60 at 24.7% local budget\n\n'
            '| Repo | Delivered | Failed | Zero-touch |\n'
            '| --- | --- | --- | --- |\n'
            '| swarm-orca | 4 | 1 | 75% |\n'
        ),
    }],
}

def state_dir():
    for i, arg in enumerate(sys.argv):
        if arg == '--state-dir' and i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    return ''

def state_file(name):
    try:
        return open(os.path.join(state_dir(), name)).read().strip()
    except OSError:
        return ''

def delivery(iid, title, wtid, whead, **kw):
    base = dict(
        id=iid, repo='swarm-orca', project='swarm-orca', issue=340,
        title=title, state='Accepted', kind='delivery',
        reason='Review accepted; awaiting delivery',
        head='bb93224d7260', baselineOk=True, authorizationOk=True,
        budgetOk=True, poolId='devin_free_models', agent='devin',
        modelId='swe-2-flash-medium',
        startedAt=now - 3 * HOUR, activityAt=now - 20 * MIN,
        durationMs=25 * MIN * 1000, interventions=0,
        delivery={'taskKey': 'swarm-orca#340', 'attemptId': iid,
                  'worktreeId': wtid,
                  'reviewedHead': whead or 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'},
    )
    base.update(kw)
    return base

def snapshot(mode):
    runs, stops = RUNS, STOPS
    if mode == 'empty':
        items = []
    elif mode == 'renew':
        items = []
        runs = [
            {'repo': 'swarm-orca', 'project': 'swarm-orca', 'startsUsed': 5,
             'maxStarts': 5, 'deadlineAt': now + 1 * DAY, 'paused': False},
            {'repo': 'swarm-expired', 'project': 'swarm-expired', 'startsUsed': 2,
             'maxStarts': 5, 'deadlineAt': now - 1000, 'paused': False},
        ]
        stops = []
    elif mode == 'reviews':
        items = [REVIEW]
    elif mode == 'decisions':
        items = [DECISION_A, DECISION_B]
    elif mode == 'delivery':
        wtid = state_file('wtid')
        whead = state_file('whead')
        items = [
            REVIEW,
            delivery('del-341', 'Accepted review pending delivery', wtid, whead),
            delivery('del-342', 'Accepted review with open PR', wtid, whead,
                     merged=False,
                     mergePrUrl='https://github.com/runrunliuliu/swarm-orca/pull/401'),
            delivery('del-343', 'Accepted review already merged', wtid, whead,
                     merged=True, mergeCommit='cb0c3a64a4d6',
                     mergePrUrl='https://github.com/runrunliuliu/swarm-orca/pull/399'),
        ]
    else:
        items = [REVIEW, DECISION_A, DECISION_B] + NOTIFICATIONS
    return {'runs': runs, 'stops': stops, 'items': items,
            'policies': POLICIES, 'report': REPORT}

mode = 'mixed'
request = {}
argv = sys.argv
for i, arg in enumerate(argv):
    if arg == '--state-dir' and i + 1 < len(argv):
        try:
            mode = open(os.path.join(argv[i + 1], 'mode')).read().strip() or 'mixed'
        except OSError:
            mode = 'mixed'
    if arg == '--request' and i + 1 < len(argv):
        try:
            request = json.loads(argv[i + 1])
        except Exception:
            request = {}

out = snapshot(mode)
# AD4 (issue #699): a manual Deliver submit takes the queue's shared claim
# first; without a granted claimResult the submit refuses as already-delivering.
if request.get('action') == 'delivery-claim':
    out['deliveryClaimResult'] = {
        'claimed': True,
        'taskKey': 'swarm-orca#340',
        'generation': 1,
        'opKey': 'e2e-delivery-claim',
    }
print(json.dumps(out))
`

writeFileSync(STUB_PATH, STUB_SOURCE)

// The Discovery settings view reads a second script that lives next to the
// center stub (`<dir>/auto_evolve_live_config.py`); without it the view only
// renders its error state. This stub answers every live request with one
// valid configured snapshot — the spec only asserts the view mounts.
const LIVE_STUB_PATH = path.join(fixtureDir, 'auto_evolve_live_config.py')
const LIVE_STUB_SOURCE = `import json, sys, time
now = int(time.time() * 1000)
DAY = 24 * 60 * 1000
out = {
    'status': 'ok',
    'snapshot': {
        'configured': True,
        'config': {
            'schemaVersion': 1,
            'paused': False,
            'authorization': {
                'repo': 'swarm-orca', 'enabled': True, 'paused': False,
                'authorizedAt': now - 2 * DAY, 'expiresAt': now + 5 * DAY,
                'dailyCap': 10, 'kinds': {'failure': True, 'efficiency': True},
            },
            'github': {'repo': 'runrunliuliu/swarm-orca'},
            'reviewer': {
                'agent': 'claude', 'model': None, 'reasoningEffort': 'high',
                'timeoutSeconds': 600, 'rounds': 2, 'maxRevisions': 2,
                'command': ['claude'],
            },
            'efficiency': {
                'policy': {
                    'version': 'v1', 'period': '1d', 'primaryMetric': 'time',
                    'unit': 'minutes', 'floor': 0.5,
                },
                'newCosts': {
                    'development': 'unknown', 'analysis': 'unknown',
                    'review': 'unknown', 'maintenance': 'unknown',
                },
                'qualityRisk': {
                    'verificationPlan': [],
                    'checks': {
                        'acceptanceCriteria': True,
                        'relatedRegression': True,
                        'noQualityDecline': True,
                    },
                },
            },
            'triage': {'labels': ['auto-evolve'], 'requireTriaged': False},
            'sources': {
                'sessionRoots': {}, 'discoverSessions': False,
                'sessionScope': 'repository', 'allowedRepos': ['swarm-orca'],
            },
        },
        'meta': {
            'authorization': {
                'state': 'active', 'effective': True, 'remainingDays': 5,
                'expiresAt': now + 5 * DAY, 'authorizedAt': now - 2 * DAY,
            },
            'usage': {
                'day': '2026-01-01', 'used': 2, 'failure': 0,
                'efficiency': 1, 'cap': 10, 'remaining': 8,
            },
            'repo': 'swarm-orca',
            'sources': [{
                'agent': 'claude', 'configured': [], 'effective': [],
                'defaultUsed': True, 'roots': [], 'missing': [],
                'sessionCount': 0, 'status': 'unconfigured',
            }],
            'grossThreshold': None, 'costsKnown': False, 'formula': '',
            'hostConfigName': 'host.json',
        },
        'recent': {'runs': [], 'latest': None},
    },
}
print(json.dumps(out))
`
writeFileSync(LIVE_STUB_PATH, LIVE_STUB_SOURCE)

function setMode(mode: string): void {
  writeFileSync(path.join(STATE_DIR, 'mode'), `${mode}\n`)
}

test.use({
  orcaAppExtraEnv: {
    ORCA_AUTO_EVOLVE_CENTER: STUB_PATH,
    ORCA_AUTO_EVOLVE_STATE_DIRS: STATE_DIR,
    // The stub prints a bare snapshot; pin the legacy one-shot path (#651
    // worker protocol expects {ok,result} frames on --serve-stdio).
    ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
  },
  launchEnv: {
    ...getGoldenStubAgentLaunchEnv(),
    ORCA_E2E_STUB_PASTE_READY: '1',
    ORCA_E2E_STUB_REPORT_DIR: stubReportDir
  }
})

async function screenshot(
  orcaPage: Page,
  testInfo: TestInfo,
  name: string
): Promise<void> {
  const cdp = await orcaPage.context().newCDPSession(orcaPage)
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
  const screenshotPath = testInfo.outputPath(name)
  writeFileSync(screenshotPath, Buffer.from(data, 'base64'))
  await testInfo.attach(name, { path: screenshotPath, contentType: 'image/png' })
}

test('auto evolve center overview colors', async ({ orcaPage }, testInfo) => {
  // Pin English so text assertions do not depend on the host locale.
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettings({ uiLanguage: 'en' })
  )
  await openCenter(orcaPage)

  // #718: the metrics band owns the counts — one review + one decision group.
  const metrics = orcaPage.getByTestId('auto-evolve-metrics')
  await expect(metrics).toBeVisible()
  await expect(metrics.getByText('Needs you')).toBeVisible()
  const needsYou = orcaPage.getByTestId('auto-evolve-needs-you')
  await expect(needsYou).toBeVisible()
  await expect(needsYou.getByTestId('needs-you-review')).toBeVisible()
  await expect(needsYou.getByTestId('needs-you-decision')).toBeVisible()

  // #718 acceptance: each needs-you row opens its detail sheet in place and
  // Esc returns focus to the row's action — nothing is pre-approved.
  const reviewOpen = needsYou.getByTestId('needs-you-review').getByRole('button', {
    name: 'Review'
  })
  await reviewOpen.click()
  const reviewSheet = orcaPage.getByTestId('review-detail-sheet')
  await expect(reviewSheet).toBeVisible()
  await expect(reviewSheet.getByText('Auto Evolve Center overview redesign')).toBeVisible()
  await orcaPage.keyboard.press('Escape')
  await expect(reviewSheet).toHaveCount(0)
  await expect(reviewOpen).toBeFocused()

  const decideOpen = needsYou.getByTestId('needs-you-decision').getByRole('button', {
    name: 'Decide'
  })
  await decideOpen.click()
  const decisionSheet = orcaPage.getByTestId('decision-detail-sheet')
  await expect(decisionSheet).toBeVisible()
  await orcaPage.keyboard.press('Escape')
  await expect(decisionSheet).toHaveCount(0)
  await expect(decideOpen).toBeFocused()

  // Nav switch: the metrics band and needs-you section are overview-only.
  const centerNav = orcaPage.getByRole('navigation', { name: 'Auto Evolve' })
  await centerNav.getByRole('button', { name: 'Goals' }).click()
  await expect(orcaPage.getByTestId('auto-evolve-goals')).toBeVisible()
  await expect(orcaPage.getByTestId('auto-evolve-metrics')).toHaveCount(0)
  await expect(orcaPage.getByTestId('auto-evolve-needs-you')).toHaveCount(0)

  // Low-frequency configuration lives in the settings menu, not the tabs.
  await centerNav.getByRole('button', { name: 'Settings' }).click()
  await orcaPage.getByRole('menuitem', { name: 'Delivery' }).click()
  await expect(orcaPage.getByTestId('auto-evolve-delivery-settings')).toBeVisible()
  await expect(orcaPage.getByTestId('auto-evolve-metrics')).toHaveCount(0)
  await centerNav.getByRole('button', { name: 'Settings' }).click()
  await orcaPage.getByRole('menuitem', { name: /Discovery/ }).click()
  await expect(orcaPage.getByTestId('auto-evolve-discovery')).toBeVisible()

  await centerNav.getByRole('button', { name: 'Overview' }).click()
  await expect(orcaPage.getByTestId('auto-evolve-metrics')).toBeVisible()

  // #758 (design-14): in-flight vs recent history groups, 4 filter pills, and
  // rendered Markdown morning report.
  await expect(orcaPage.getByTestId('overview-group-in-flight')).toBeVisible()
  await expect(orcaPage.getByTestId('overview-group-history')).toBeVisible()
  await orcaPage.getByTestId('overview-filter-in_flight').click()
  await expect(orcaPage.getByTestId('overview-group-in-flight')).toBeVisible()
  await expect(orcaPage.getByTestId('overview-group-history')).toHaveCount(0)
  await orcaPage.getByTestId('overview-filter-delivered').click()
  await expect(orcaPage.getByText('Warm Devin model resolver for idle terminals')).toBeVisible()
  await expect(orcaPage.getByText('Scheduler rejects local_budget pools')).toHaveCount(0)
  await orcaPage.getByTestId('overview-filter-abnormal').click()
  await expect(orcaPage.getByText('Scheduler rejects local_budget pools')).toBeVisible()
  await expect(orcaPage.getByText('Warm Devin model resolver for idle terminals')).toHaveCount(0)
  await orcaPage.getByTestId('overview-filter-all').click()
  await expect(orcaPage.getByTestId('overview-group-in-flight')).toBeVisible()
  await expect(orcaPage.getByTestId('overview-group-history')).toBeVisible()

  await orcaPage.getByTestId('auto-evolve-report-bar').click()
  const reportMarkdown = orcaPage.getByTestId('auto-evolve-report-markdown')
  await expect(reportMarkdown).toBeVisible()
  await expect(reportMarkdown.getByRole('table')).toBeVisible()
  await expect(reportMarkdown.getByRole('heading', { name: 'Auto Evolve morning report' })).toBeVisible()

  await screenshot(orcaPage, testInfo, 'overview-mixed-light.png')

  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'dark' })
  )
  await expect(orcaPage.locator('html')).toHaveClass(/dark/)
  await screenshot(orcaPage, testInfo, 'overview-mixed-dark.png')
  await reportMarkdown.scrollIntoViewIfNeeded()
  await screenshot(orcaPage, testInfo, 'overview-report-markdown-dark.png')

  // Narrow viewport: the metrics band, needs-you and 4-column run rows must
  // reflow without horizontal overflow.
  const wideViewport = orcaPage.viewportSize()
  await orcaPage.setViewportSize({ width: 720, height: 760 })
  await orcaPage.getByTestId('auto-evolve-recent-runs').scrollIntoViewIfNeeded()
  const hasHorizontalOverflow = await orcaPage.evaluate(() => {
    const card = document.querySelector('[data-testid="auto-evolve-recent-runs"]')
    return card ? card.scrollWidth > card.clientWidth + 1 : false
  })
  expect(hasHorizontalOverflow).toBe(false)
  await screenshot(orcaPage, testInfo, 'overview-mixed-narrow-dark.png')
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'light' })
  )
  await screenshot(orcaPage, testInfo, 'overview-mixed-narrow-light.png')
  await orcaPage.setViewportSize(wideViewport ?? { width: 1280, height: 800 })

  // Decisions-only backlog: one shared decision group, no review row.
  setMode('decisions')
  await orcaPage.reload()
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'light' })
  )
  await openCenter(orcaPage)
  await expect(
    orcaPage.getByTestId('auto-evolve-needs-you').getByTestId('needs-you-decision')
  ).toBeVisible()
  await expect(
    orcaPage.getByTestId('auto-evolve-needs-you').getByTestId('needs-you-review')
  ).toHaveCount(0)
  await screenshot(orcaPage, testInfo, 'overview-decisions-amber.png')

  // Empty pending state: no needs-you section, recent list stays empty.
  setMode('empty')
  await orcaPage.reload()
  await openCenter(orcaPage)
  await expect(orcaPage.getByTestId('auto-evolve-needs-you')).toHaveCount(0)
  await expect(
    orcaPage.getByText('No Auto Evolve tasks recorded yet.', { exact: false })
  ).toBeVisible()
  await screenshot(orcaPage, testInfo, 'overview-empty.png')

  setMode('mixed')
  await orcaPage.reload()
  await openTasks(orcaPage)
  await screenshot(orcaPage, testInfo, 'tasks-without-center.png')

  // Sanity: back on the center the mixed snapshot rendered its rows (DOM).
  await openCenter(orcaPage)
  await expect(
    orcaPage.getByText('Auto Evolve Center overview redesign', { exact: true })
  ).toBeVisible()
})

test('auto evolve renew authorization banner', async ({ orcaPage }, testInfo) => {
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettings({ uiLanguage: 'en' })
  )
  setMode('renew')
  await orcaPage.reload()
  await orcaPage.waitForFunction(
    () => window.__store?.getState().workspaceSessionReady === true,
    null,
    { timeout: 30_000 }
  )
  await openCenter(orcaPage)

  // One banner per renewable run: exhausted and expired hints, and the strip
  // copy stays suppressed while the overview owns the action.
  await expect(
    orcaPage.getByText(
      'Start limit reached — confirm renewal to continue automatic processing.'
    )
  ).toBeVisible()
  await expect(
    orcaPage.getByText(
      'Authorization expired — confirm renewal to resume automatic processing.'
    )
  ).toBeVisible()
  await expect(
    orcaPage.getByRole('button', { name: 'Renew authorization' })
  ).toHaveCount(2)
  await screenshot(orcaPage, testInfo, 'overview-renew-banners.png')

  await orcaPage
    .getByRole('button', { name: 'Renew authorization' })
    .first()
    .click()
  await expect(
    orcaPage.getByRole('button', { name: 'Confirm renewal' })
  ).toBeVisible()
  await expect(orcaPage.getByText(/maxStarts 5/)).toBeVisible()
  await screenshot(orcaPage, testInfo, 'overview-renew-confirm.png')

  await openTasks(orcaPage)
  await expect(orcaPage.getByRole('button', { name: 'Renew authorization' })).toHaveCount(0)
  await screenshot(orcaPage, testInfo, 'tasks-without-renew-banners.png')
})

type StubAgentReport = {
  argv: string[]
  cwd: string
  submissions: { text: string; at: string }[]
}

function readStubAgentReports(cwd: string): { path: string; report: StubAgentReport }[] {
  let names: string[]
  try {
    names = readdirSync(stubReportDir)
  } catch {
    return []
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const reportPath = path.join(stubReportDir, name)
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this spec owns the stub's report files; malformed JSON fails the parse itself.
      const report = JSON.parse(readFileSync(reportPath, 'utf8')) as StubAgentReport
      return { path: reportPath, report }
    })
    .filter((entry) => entry.report.cwd === cwd)
}

test('auto evolve center accepted deliveries', async ({
  orcaPage,
  seededRepoPath
}, testInfo) => {
  test.setTimeout(120_000)
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettings({
      uiLanguage: 'en',
      // The deliver launch resolves its agent from settings; point claude at
      // the golden stub so the submitted instruction lands on disk.
      defaultTuiAgent: 'claude',
      agentCmdOverrides: { claude: 'golden-stub-agent' },
      agentDefaultArgs: { claude: '' }
    })
  )
  // The seeded linked worktree gives the delivery entry a real workspace id;
  // its live HEAD becomes the item's reviewedHead so the staleness check passes.
  const linkedHandle = await orcaPage.waitForFunction(
    (mainPath: string) => {
      const store = window.__store
      if (!store) {
        return null
      }
      const worktrees = Object.values(store.getState().worktreesByRepo).flat() as {
        id: string
        path: string
        head?: string | null
      }[]
      const found = worktrees.find((worktree) => worktree.path !== mainPath)
      // `head` populates asynchronously after the worktree row appears; the
      // stub's reviewedHead must match the live HEAD or submit refuses on drift.
      return found?.head
        ? { id: found.id, path: found.path, head: found.head }
        : null
    },
    seededRepoPath,
    { timeout: 60_000 }
  )
  const linked = (await linkedHandle.jsonValue()) as {
    id: string
    path: string
    head: string
  } | null
  expect(linked?.id).toBeTruthy()
  writeFileSync(path.join(STATE_DIR, 'wtid'), `${linked?.id ?? ''}\n`)
  writeFileSync(path.join(STATE_DIR, 'whead'), `${linked?.head ?? ''}\n`)

  setMode('delivery')
  await orcaPage.reload()
  await orcaPage.waitForFunction(
    () => window.__store?.getState().workspaceSessionReady === true,
    null,
    { timeout: 30_000 }
  )
  await openCenter(orcaPage)

  // Overview: the accepted items show their awaiting-delivery state.
  await expect(orcaPage.getByText('Accepted · awaiting delivery')).toBeVisible()
  await screenshot(orcaPage, testInfo, 'overview-accepted-deliveries.png')

  // The recorder rides the page's CDP session, which a reload tears down —
  // start it on the settled page so the clip covers the column, not navigation.
  const recordingDir = testInfo.outputPath('delivery-column-recording')
  const recording = await startRecording(orcaPage, {
    outDir: recordingDir,
    scope: 'caller-scoped'
  })
  try {
    // The badge counts pending reviews only — the three delivery items must
    // not inflate it.
    await orcaPage
      .getByTestId('auto-evolve-center')
      .getByRole('button', { name: 'Reviews 1' })
      .click()
    const stream = orcaPage.getByTestId('delivery-stream')
    await expect(stream).toBeVisible()
    // Pending + awaiting-merge only: the merged item left the column.
    await expect(stream.getByTestId('delivery-item')).toHaveCount(2)
    await expect(stream.getByText('Awaiting merge')).toBeVisible()
    await expect(
      stream
        .getByTestId('delivery-item')
        .filter({ hasText: 'Accepted review with open PR' })
        .getByRole('link', { name: 'PR' })
    ).toHaveAttribute('href', 'https://github.com/runrunliuliu/swarm-orca/pull/401')
    await screenshot(orcaPage, testInfo, 'reviews-delivery-column.png')

    // The pending item offers the shared Deliver entry; opening it shows the
    // same confirmation the sidebar and task page use.
    const deliver = stream
      .getByTestId('delivery-item')
      .filter({ hasText: 'Accepted review pending delivery' })
      .getByTestId('task-workbench-deliver-action')
    await expect(deliver).toBeVisible()
    await deliver.click()
    const confirm = orcaPage.getByTestId('task-workbench-deliver-confirm')
    await expect(confirm).toBeVisible()
    await screenshot(orcaPage, testInfo, 'deliver-confirm.png')

    // Submit for real: the golden stub agent is the resolved claude command,
    // so the instruction lands in its report instead of a live agent.
    const targetBranch = orcaPage.getByTestId('task-workbench-deliver-target-branch')
    if ((await targetBranch.inputValue()).trim() === '') {
      await targetBranch.fill('master')
    }
    await orcaPage.getByTestId('task-workbench-deliver-submit').click()

    // Exactly one agent process in the delivered workspace, and exactly one
    // submitted message — the write plus its Enter, nothing resent. The report
    // file exists from first render; the submission lands a beat later, so the
    // poll waits on the submission itself.
    await expect
      .poll(
        () => readStubAgentReports(linked?.path ?? '')[0]?.report.submissions.length ?? 0,
        {
          timeout: 60_000,
          message: 'the stub agent never received the delivery submission'
        }
      )
      .toBe(1)
    const reports = readStubAgentReports(linked?.path ?? '')
    expect(reports).toHaveLength(1)
    expect(reports[0]!.report.submissions).toHaveLength(1)
    const instruction = reports[0]!.report.submissions[0]!.text
    expect(instruction).toContain('Run the worktree-delivery flow for this workspace.')
    // The #332 receipt step rides the instruction exactly once and carries the
    // ledger coordinates — never a --state-dir the agent could not know.
    expect(instruction.split('Auto Evolve receipt')).toHaveLength(2)
    expect(instruction).toContain('record-merge')
    expect(instruction).toContain('--task-key "swarm-orca#340"')
    expect(instruction).toContain('--attempt-id "del-341"')
    expect(instruction).toContain(`--reviewed-head "${linked?.head ?? ''}"`)
    // The prose may name --state-dir to forbid it; the command itself must not
    // carry one — the agent resolves the ledger through fixed configuration.
    const mergeCommand =
      instruction.split('\n').find((line) => line.includes('record-merge')) ?? ''
    expect(mergeCommand).not.toContain('--state-dir')
    // One bracketed paste and one Enter on the raw stdin — the same shape the
    // failure spec pins for the blind-write path.
    const rawInput = readFileSync(`${reports[0]!.path}.stdin`, 'utf8')
    expect(rawInput.split('\x1b[200~')).toHaveLength(2)
    expect(rawInput.split('\x1b[201~')).toHaveLength(2)
    expect(rawInput.slice(rawInput.indexOf('\x1b[201~') + '\x1b[201~'.length)).toBe('\r')
    // `submissions` is the write: paste + Enter reached the composer and was
    // submitted. A `turn_started` claim would need an agent hook report the
    // stub never emits, so nothing here asserts a turn began.
    await orcaPage.waitForTimeout(500)
  } finally {
    const artifact = await recording.stop()
    if (artifact.videoPath) {
      await testInfo.attach('delivery-column', {
        path: artifact.videoPath,
        contentType: 'video/mp4'
      })
    }
  }
})
