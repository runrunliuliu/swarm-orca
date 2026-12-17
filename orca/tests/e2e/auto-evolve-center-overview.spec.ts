import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'

// The decision center backend is any executable the main process can run as
// `python3 -B <script> --state-dir <dir> --request <json>`; a stub lets the
// spec serve canned snapshots without standing up the real M2 ledgers.
const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'ae-center-e2e-'))
const STATE_DIR = path.join(fixtureDir, 'state')
const STUB_PATH = path.join(fixtureDir, 'center-stub.py')
mkdirSync(STATE_DIR, { recursive: true })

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
         agent='devin', modelId='swe-2-flash-medium', poolId='devin_free_models',
         startedAt=now - 5 * HOUR, activityAt=now - 2 * HOUR,
         durationMs=22 * MIN * 1000, interventions=0),
    item(id='fail-329', issue=329, title='Scheduler rejects local_budget pools',
         state='Failed', reason='Verification failed: typecheck',
         agent='devin', modelId='swe-2-flash-medium', poolId='devin_free_models',
         startedAt=now - 6 * HOUR, activityAt=now - 4 * HOUR,
         durationMs=18 * MIN * 1000, interventions=2),
    item(id='run-332', issue=332, title='E2E screenshot verification spec',
         state='Validating', reason='Running verification suite',
         agent='devin', modelId='swe-2-flash-medium', poolId='devin_free_models',
         startedAt=now - 9 * MIN, activityAt=now - 2 * MIN,
         durationMs=7 * MIN * 1000, interventions=0),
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
            '## Auto Evolve morning report\n\n'
            '- Delivered: 4 tasks merged overnight\n'
            '- Awaiting review: 1 pull request\n'
            '- Decisions needed: 1 design question\n'
            '- Pool devin_free_models at 24.7% local budget\n'
        ),
    }],
}

def snapshot(mode):
    if mode == 'empty':
        items = []
    elif mode == 'reviews':
        items = [REVIEW]
    elif mode == 'decisions':
        items = [DECISION_A, DECISION_B]
    else:
        items = [REVIEW, DECISION_A, DECISION_B] + NOTIFICATIONS
    return {'runs': RUNS, 'stops': STOPS, 'items': items,
            'policies': POLICIES, 'report': REPORT}

mode = 'mixed'
argv = sys.argv
for i, arg in enumerate(argv):
    if arg == '--state-dir' and i + 1 < len(argv):
        try:
            mode = open(os.path.join(argv[i + 1], 'mode')).read().strip() or 'mixed'
        except OSError:
            mode = 'mixed'
        break
print(json.dumps(snapshot(mode)))
`

writeFileSync(STUB_PATH, STUB_SOURCE)

function setMode(mode: string): void {
  writeFileSync(path.join(STATE_DIR, 'mode'), `${mode}\n`)
}

test.use({
  orcaAppExtraEnv: {
    ORCA_AUTO_EVOLVE_CENTER: STUB_PATH,
    ORCA_AUTO_EVOLVE_STATE_DIRS: STATE_DIR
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

async function openCenter(orcaPage: Page): Promise<void> {
  await orcaPage.evaluate(() => window.__store?.getState().setActiveView('tasks'))
  await expect(orcaPage.getByTestId('auto-evolve-entry-bar')).toBeVisible()
  await orcaPage
    .getByTestId('auto-evolve-entry-bar')
    .getByRole('button', { name: /Auto Evolve/ })
    .click()
  await expect(orcaPage.getByTestId('auto-evolve-overview')).toBeVisible()
}

test('auto evolve center overview colors', async ({ orcaPage }, testInfo) => {
  // Pin English so text assertions do not depend on the host locale.
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettings({ uiLanguage: 'en' })
  )
  await openCenter(orcaPage)

  // Mixed pending state: blue strip + review row, amber decision rows.
  await expect(orcaPage.getByText('2 need you')).toBeVisible()
  await screenshot(orcaPage, testInfo, 'overview-mixed-light.png')

  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'dark' })
  )
  await expect(orcaPage.locator('html')).toHaveClass(/dark/)
  await screenshot(orcaPage, testInfo, 'overview-mixed-dark.png')

  // Decisions-only backlog: the strip and badge fall back to amber.
  setMode('decisions')
  await orcaPage.reload()
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'light' })
  )
  await openCenter(orcaPage)
  await expect(orcaPage.getByText('1 need you')).toBeVisible()
  await screenshot(orcaPage, testInfo, 'overview-decisions-amber.png')

  // Empty pending state: quiet dashed strip, neutral pills only.
  setMode('empty')
  await orcaPage.reload()
  await openCenter(orcaPage)
  await expect(
    orcaPage.getByText('No pending decisions or reviews', { exact: false })
  ).toBeVisible()
  await screenshot(orcaPage, testInfo, 'overview-empty.png')

  // Entry bar on the tasks tab with the run strip and pending badge.
  setMode('mixed')
  await orcaPage.reload()
  await orcaPage.evaluate(() => window.__store?.getState().setActiveView('tasks'))
  await expect(orcaPage.getByTestId('auto-evolve-entry-bar')).toBeVisible()
  await screenshot(orcaPage, testInfo, 'entry-bar-tasks.png')

  // Sanity: back on the center the mixed snapshot rendered its rows (DOM).
  await openCenter(orcaPage)
  await expect(
    orcaPage.getByText('Auto Evolve Center overview redesign', { exact: true })
  ).toBeVisible()
})
