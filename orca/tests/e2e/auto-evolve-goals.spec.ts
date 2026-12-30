import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'

// AE-14 goals e2e: the stub center serves a snapshot carrying one configured
// project plus canned goals-index/goals-save answers, so the spec exercises
// the real IPC path, the Goals view, the editor save flow and the sidebar
// Target-icon deep link without standing up the M3 ledgers.
const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'ae-goals-e2e-'))
const STATE_DIR = path.join(fixtureDir, 'state')
const STUB_PATH = path.join(fixtureDir, 'center-stub.py')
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

def request():
    for i, arg in enumerate(sys.argv):
        if arg == '--request' and i + 1 < len(sys.argv):
            try:
                return json.loads(sys.argv[i + 1])
            except ValueError:
                return {}
    return {}

REPO = state_file('repo-id')
REPO_TAG = 'id:' + REPO if REPO else ''

def goal(gid, title, priority, labels, keywords, metrics, deferred, reason=None):
    return {'id': gid, 'title': title, 'priority': priority,
            'match': {'labels': labels, 'keywords': keywords},
            'metrics': metrics, 'deferred': deferred, 'reason': reason}

GOALS = [
    goal('flake-free', 'Cut e2e flake rate below 2%', 'P0',
         ['e2e', 'flake'], ['flaky', 'screenshot', 'e2e'], ['flake_rate'], False),
    goal('ae-ranking', 'Goal-driven candidate ranking', 'P1',
         [], ['ranking', 'goals', 'auto-evolve'], ['promotion_rate'], False),
    goal('docs-refresh', 'Refresh auto-evolve docs', 'P3',
         ['docs'], ['documentation'], [], True, 'Paused until ranking stabilizes'),
]

def summary(gid, title, priority, deferred, via):
    out = {'id': gid, 'title': title, 'priority': priority,
           'deferred': deferred, 'via': via}
    if deferred:
        out['reason'] = 'Paused until ranking stabilizes'
    return out

def row(issue, title, state, admitted, base, goal_rank, change, primary,
        matched, deferred, deferred_reason, reasons):
    return {'issue': issue, 'title': title, 'state': state, 'admitted': admitted,
            'baselineRank': base, 'goalRank': goal_rank, 'headChange': change,
            'goalVersion': 3, 'matchedGoals': matched, 'primaryGoal': primary,
            'deferred': deferred, 'deferredReason': deferred_reason,
            'reasons': reasons}

PRIMARY_FLAKE = {'id': 'flake-free', 'title': 'Cut e2e flake rate below 2%',
                 'priority': 'P0', 'deferred': False}
PRIMARY_RANK = {'id': 'ae-ranking', 'title': 'Goal-driven candidate ranking',
                'priority': 'P1', 'deferred': False}
PRIMARY_DOCS = {'id': 'docs-refresh', 'title': 'Refresh auto-evolve docs',
                'priority': 'P3', 'deferred': True}

RANKING = [
    row(401, 'E2E screenshot verification spec', 'Eligible', True, 3, 1,
        'promoted', PRIMARY_FLAKE,
        [summary('flake-free', 'Cut e2e flake rate below 2%', 'P0', False,
                 ['label:e2e', 'keyword:screenshot']),
         summary('ae-ranking', 'Goal-driven candidate ranking', 'P1', False,
                 ['keyword:e2e'])],
        False, None, []),
    row(402, 'Auto Evolve goals ranking backend', 'Eligible', True, 1, 2,
        'demoted', PRIMARY_RANK,
        [summary('ae-ranking', 'Goal-driven candidate ranking', 'P1', False,
                 ['keyword:ranking', 'keyword:goals'])],
        False, None, []),
    row(403, 'Docs refresh for swarm skills', 'Eligible', True, 2, 3,
        'demoted', PRIMARY_DOCS,
        [summary('docs-refresh', 'Refresh auto-evolve docs', 'P3', True,
                 ['label:docs'])],
        True, 'Paused until ranking stabilizes', []),
    row(404, 'Unrelated chore: bump dependencies', 'Eligible', True, 4, 4,
        'same', None, [], False, None, []),
    row(405, 'Budget reserve decision', 'NeedsDecision', False, None, None,
        None, None, [], False, None, ['budget_hold']),
]

def project_summary():
    if not REPO:
        return None
    return {
        'repo': REPO_TAG, 'project': 'swarm-orca', 'status': 'active',
        'error': None,
        'current': {'version': 3, 'at': now - 2 * DAY, 'updatedBy': 'ui',
                    'authoritative': True, 'goals': GOALS},
        'comparison': {
            'status': 'active', 'version': 3, 'at': now - 2 * DAY,
            'updatedBy': 'ui', 'authoritative': True, 'error': None,
            'goals': GOALS,
            'counts': {'goals': 3, 'deferred': 1, 'admitted': 4,
                       'matchedAdmitted': 3, 'deferredHits': 1,
                       'headChanged': 2, 'notAdmitted': 1},
            'ranking': RANKING,
            'snapshotPath': '/state/goals-snapshot-3.json',
            'snapshotAt': now - DAY, 'planStatus': 'ok',
        },
        'stats': {
            'schemaVersion': 1, 'configured': True,
            'versions': [
                {'version': 1, 'at': now - 9 * DAY, 'updatedBy': 'cli',
                 'authoritative': False, 'goals': 2, 'deferred': 0},
                {'version': 2, 'at': now - 5 * DAY, 'updatedBy': 'cli',
                 'authoritative': False, 'goals': 3, 'deferred': 1},
                {'version': 3, 'at': now - 2 * DAY, 'updatedBy': 'ui',
                 'authoritative': True, 'goals': 3, 'deferred': 1},
            ],
            'stats': [
                {'version': 3, 'label': 'v3', 'at': now - 2 * DAY,
                 'sampleSize': 12, 'completed': 9, 'failed': 2,
                 'inProgress': 1, 'completionRate': 0.818,
                 'avgDurationMs': 1800000, 'durationUnknown': 1,
                 'interventionRate': 0.25, 'interventionUnknown': 0},
                {'version': None, 'label': 'pre-goals', 'at': None,
                 'sampleSize': 20, 'completed': 14, 'failed': 4,
                 'inProgress': 2, 'completionRate': 0.778,
                 'avgDurationMs': 2400000, 'durationUnknown': 3,
                 'interventionRate': 0.4, 'interventionUnknown': 2},
            ],
            'methodology': ('executed attempts only (launch sent); version = '
                            'recorded at launch else version active at start'),
        },
    }

def snapshot():
    goals = [project_summary()] if project_summary() else []
    return {'runs': [], 'stops': [], 'items': [], 'policies': [],
            'goals': goals,
            'report': {'generatedAt': now, 'reports': []}}

def goals_index():
    if not REPO:
        return []
    return [{'repo': REPO_TAG, 'project': 'swarm-orca', 'goalsVersion': 3,
             'goalCount': 3, 'deferredCount': 1}]

req = request()
action = req.get('action', 'snapshot')
if action == 'goals-index':
    print(json.dumps(goals_index()))
elif action == 'goals-save':
    try:
        with open(os.path.join(state_dir(), 'saved-goals.json'), 'w') as fh:
            json.dump(req.get('goals'), fh)
    except OSError:
        pass
    print(json.dumps(snapshot()))
else:
    print(json.dumps(snapshot()))
`

writeFileSync(STUB_PATH, STUB_SOURCE)

function setRepoId(repoId: string): void {
  writeFileSync(path.join(STATE_DIR, 'repo-id'), `${repoId}\n`)
}

test.use({
  orcaAppExtraEnv: {
    ORCA_AUTO_EVOLVE_CENTER: STUB_PATH,
    ORCA_AUTO_EVOLVE_STATE_DIRS: STATE_DIR,
    // The stub prints a bare snapshot; pin the legacy one-shot path (#651
    // worker protocol expects {ok,result} frames on --serve-stdio).
    ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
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

test('auto evolve goals view, editor and sidebar deep link', async ({
  orcaPage
}, testInfo) => {
  test.setTimeout(120_000)
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettings({ uiLanguage: 'en' })
  )
  const repoId = await orcaPage.evaluate(
    () => window.__store?.getState().repos[0]?.id ?? ''
  )
  expect(repoId).not.toBe('')
  setRepoId(repoId)

  await openCenter(orcaPage)
  const center = orcaPage.getByTestId('auto-evolve-center')
  await center.getByRole('button', { name: 'Goals', exact: true }).click()
  const goals = orcaPage.getByTestId('auto-evolve-goals')
  await expect(goals).toBeVisible()

  // Comparison table: promoted P0 hit, deferred hit and a blocked candidate.
  // The feed re-polls every 15s; the first snapshot predates setRepoId, so the
  // goals rows land on the next poll — allow one full interval plus slack.
  const rowTimeout = { timeout: 30_000 }
  await expect(goals.getByText('E2E screenshot verification spec')).toBeVisible(rowTimeout)
  await expect(goals.getByText('Auto Evolve goals ranking backend')).toBeVisible(rowTimeout)
  await expect(goals.getByText('Budget reserve decision')).toBeVisible(rowTimeout)
  await screenshot(orcaPage, testInfo, 'goals-view-light.png')

  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'dark' })
  )
  await expect(orcaPage.locator('html')).toHaveClass(/dark/)
  await screenshot(orcaPage, testInfo, 'goals-view-dark.png')
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'light' })
  )

  // Editor: draft rows, deferred toggle area, then a real goals-save through
  // IPC which also refreshes the sidebar goals index.
  await goals.getByRole('button', { name: 'Edit goals' }).click()
  await expect(goals.getByPlaceholder('goal-id')).toHaveCount(3)
  await screenshot(orcaPage, testInfo, 'goals-editor.png')
  await goals.getByRole('button', { name: /Save as goals\.v4/ }).click()
  await expect(goals.getByRole('button', { name: 'Edit goals' })).toBeVisible()

  // The saved version lands in the stub's state dir — proof the write path ran.
  await expect
    .poll(() => {
      try {
        const saved = JSON.parse(
          readFileSync(path.join(STATE_DIR, 'saved-goals.json'), 'utf8')
        )
        return Array.isArray(saved) ? saved.length : 0
      } catch {
        return 0
      }
    })
    .toBe(3)

  // Sidebar: the repo header Target icon appears once the index reports the
  // repo. Header actions stay collapsed (max-w-0) until the row is hovered.
  const goalsLink = orcaPage.locator('button[aria-label^="Project goals for"]')
  await expect(goalsLink).toBeAttached({ timeout: 30_000 })
  await orcaPage.locator('div[data-repo-header-id]').first().hover()
  await expect(goalsLink).toBeVisible({ timeout: 30_000 })
  await screenshot(orcaPage, testInfo, 'sidebar-goals-icon.png')
  await goalsLink.click()
  await expect(orcaPage.getByTestId('auto-evolve-goals')).toBeVisible()
  await expect(
    orcaPage.getByTestId('auto-evolve-goals').getByLabel('Project')
  ).toHaveValue(`id:${repoId}`)
  await screenshot(orcaPage, testInfo, 'goals-deep-link.png')
})
