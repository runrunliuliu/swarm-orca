import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { openCenter } from './helpers/auto-evolve-sidebar'
import { expect, test } from './helpers/orca-app'

// Issue #770 Phase 2 e2e: the stub center serves a snapshot carrying one
// configured project, a pending Goals evolution proposal and a direction
// anchor, plus canned goals-proposal-decide / goals-direction-save answers.
// The spec exercises the real IPC path end to end: Overview Needs-you row and
// nav badges, the Goals banner + direction card + editor handoff, the
// Decisions stream proposal card, the decide write path (the stub flips the
// proposal into history and bumps goals.v3 -> v4 so the pending-judge strip
// appears), and the direction save write path. Screenshots land via CDP.
const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'ae-proposals-e2e-'))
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

def state_json(name):
    try:
        return json.loads(open(os.path.join(state_dir(), name)).read())
    except (OSError, ValueError):
        return None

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
    goal('legacy-tracker', 'Legacy issue tracker metrics', 'P2',
         ['tracker'], ['legacy'], ['issue_velocity'], False),
]

DRAFT_GOALS = [
    goal('flake-free', 'Cut e2e flake rate below 1%', 'P0',
         ['e2e', 'flake'], ['flaky', 'screenshot', 'e2e'], ['flake_rate'], False),
    goal('ae-ranking', 'Goal-driven candidate ranking', 'P1',
         [], ['ranking', 'goals', 'auto-evolve'], ['promotion_rate'], False),
    goal('docs-refresh', 'Refresh auto-evolve docs', 'P3',
         ['docs'], ['documentation'], [], True, 'Paused until ranking stabilizes'),
    goal('proposal-coverage', 'Cover goals-proposal decide path in e2e', 'P1',
         ['e2e'], ['proposal', 'goals'], [], False),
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
PRIMARY_COVER = {'id': 'proposal-coverage',
                 'title': 'Cover goals-proposal decide path in e2e',
                 'priority': 'P1', 'deferred': False}

RANKING = [
    row(410, 'Goals proposal decide e2e coverage', 'Eligible', True, 4, 1,
        'promoted', PRIMARY_COVER,
        [summary('proposal-coverage',
                 'Cover goals-proposal decide path in e2e', 'P1', False,
                 ['keyword:proposal'])],
        False, None, []),
    row(411, 'Docs refresh for swarm skills', 'Eligible', True, 2, 3,
        'demoted', None, [], True, 'Paused until ranking stabilizes', []),
    row(412, 'Unrelated chore: bump dependencies', 'Eligible', True, 3, 4,
        'same', None, [], False, None, []),
]

PROPOSAL = {
    'id': 'prop-20261130-01', 'repo': REPO_TAG, 'status': 'pending',
    'baseVersion': 3, 'targetVersion': 4,
    'createdAt': now - 5 * HOUR, 'decidedAt': None, 'decisionMode': None,
    'appliedVersion': None, 'edited': False,
    'trigger': {'reasons': ['unmatched_growth', 'stale_archive_candidate'],
                'snapshotName': 'goals-snapshot-3.json',
                'unmatchedIssues': [410, 411], 'unmatchedFingerprint': 'fp-e2e',
                'coreCounts': {'admitted': 4, 'unmatched': 2}},
    'summary': ('Planner proposes archiving the stale tracker goal, tightening '
                'the flake target, and adding coverage for the proposal decide path.'),
    'draftGoals': DRAFT_GOALS,
    'changes': {
        'keep': [{'id': 'ae-ranking',
                  'reason': 'still matches the ranking work in flight'}],
        'update': [{'id': 'flake-free',
                    'reason': 'tightened target after two clean weeks',
                    'evidenceIssues': [388]}],
        'defer': [{'id': 'docs-refresh',
                   'reason': 'keep deferred until ranking stabilizes'}],
        'add': [{'id': 'proposal-coverage',
                 'reason': 'unmatched proposal work needs a goal',
                 'evidenceIssues': [410]}],
        'archive': [{'id': 'legacy-tracker',
                     'reason': 'no matching issues admitted in 30 days',
                     'evidenceIssues': [401]}],
    },
    'evidenceIssues': [388, 401, 410],
    'proposedMatches': [{'issue': 410, 'goalId': 'proposal-coverage',
                         'reason': 'keyword:proposal'}],
    'expectedImpact': {
        'previewMode': 'virtual',
        'disclaimer': 'Virtual proposal preview - the next collect judge re-checks after adoption',
        'counts': {'promoted': 1, 'demoted': 1, 'same': 1},
        'topItems': [
            {'issue': 410, 'title': 'Goals proposal decide e2e coverage',
             'baselineRank': 4, 'goalRank': 1, 'headChange': 'promoted',
             'primaryGoal': {'id': 'proposal-coverage',
                             'title': 'Cover goals-proposal decide path in e2e',
                             'priority': 'P1', 'deferred': False},
             'reason': 'new P1 goal match'},
            {'issue': 411, 'title': 'Docs refresh for swarm skills',
             'baselineRank': 2, 'goalRank': 3, 'headChange': 'demoted',
             'primaryGoal': None, 'reason': 'deferred goal only'},
            {'issue': 412, 'title': 'Unrelated chore: bump dependencies',
             'baselineRank': 3, 'goalRank': 4, 'headChange': 'same',
             'primaryGoal': None, 'reason': None},
        ],
    },
    'docWarnings': [],
}

def decided():
    return state_json('decided-proposal.json')

def applied_version(d):
    # authoritative/observe both adopt the draft as the next goals version.
    return 4 if d and d.get('mode') in ('authoritative', 'observe') else None

def project_summary():
    if not REPO:
        return None
    d = decided()
    current_version = applied_version(d) or 3
    current = {'version': current_version, 'at': now - 2 * DAY,
               'updatedBy': 'ui', 'authoritative': True, 'goals': GOALS}
    if d and applied_version(d):
        current['at'] = now
        current['updatedBy'] = 'proposal'
    return {
        'repo': REPO_TAG, 'project': 'swarm-orca', 'status': 'active',
        'error': None,
        'current': current,
        'comparison': {
            'status': 'active', 'version': 3, 'at': now - 2 * DAY,
            'updatedBy': 'ui', 'authoritative': True, 'error': None,
            'goals': GOALS,
            'counts': {'goals': 4, 'deferred': 1, 'admitted': 3,
                       'matchedAdmitted': 2, 'deferredHits': 1,
                       'headChanged': 1, 'notAdmitted': 1},
            'ranking': RANKING,
            'snapshotPath': '/state/goals-snapshot-3.json',
            'snapshotAt': now - DAY, 'planStatus': 'ok',
        },
        'stats': {
            'schemaVersion': 1, 'configured': True,
            'versions': [
                {'version': current_version, 'at': now - 2 * DAY,
                 'updatedBy': 'ui', 'authoritative': True, 'goals': 4,
                 'deferred': 1},
            ],
            'stats': [],
            'methodology': 'executed attempts only',
        },
    }

def proposal_entry():
    if not REPO:
        return None
    d = decided()
    if d:
        hist = dict(PROPOSAL)
        hist.update({'status': 'decided', 'decisionMode': d.get('mode'),
                     'decidedAt': now, 'appliedVersion': applied_version(d),
                     'edited': bool(d.get('editedGoals'))})
        return {'repo': REPO_TAG, 'project': 'swarm-orca', 'pending': None,
                'history': [hist], 'suppressed': []}
    return {'repo': REPO_TAG, 'project': 'swarm-orca', 'pending': PROPOSAL,
            'history': [], 'suppressed': []}

def direction_entry():
    if not REPO:
        return None
    saved = state_json('saved-direction.json')
    if saved:
        return {'repo': REPO_TAG, 'project': 'swarm-orca',
                'docPaths': saved.get('docPaths') or ['docs/auto-evolve/direction.md'],
                'summary': saved.get('summary', ''),
                'updatedAt': now, 'configured': True, 'error': None}
    return {'repo': REPO_TAG, 'project': 'swarm-orca',
            'docPaths': ['docs/auto-evolve/direction.md'],
            'summary': ('Keep auto-evolve focused on Orca UX quality and swarm '
                        'reliability; no speculative refactors.'),
            'updatedAt': now - 3 * DAY, 'configured': True, 'error': None}

def snapshot():
    goals = [project_summary()] if project_summary() else []
    proposals = [proposal_entry()] if proposal_entry() else []
    directions = [direction_entry()] if direction_entry() else []
    return {'runs': [], 'stops': [], 'items': [], 'policies': [],
            'goals': goals, 'goalProposals': proposals,
            'goalDirections': directions,
            'report': {'generatedAt': now, 'reports': []}}

def goals_index():
    if not REPO:
        return []
    d = decided()
    version = applied_version(d) or 3
    return [{'repo': REPO_TAG, 'project': 'swarm-orca', 'goalsVersion': version,
             'goalCount': 4, 'deferredCount': 1}]

action = request().get('action', 'snapshot')
if action == 'goals-proposal-decide':
    try:
        with open(os.path.join(state_dir(), 'decided-proposal.json'), 'w') as fh:
            json.dump(request(), fh)
    except OSError:
        pass
    print(json.dumps(snapshot()))
elif action == 'goals-direction-save':
    try:
        with open(os.path.join(state_dir(), 'saved-direction.json'), 'w') as fh:
            json.dump(request(), fh)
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

test('auto evolve goals proposal, direction and decide flow', async ({
  orcaPage
}, testInfo) => {
  test.setTimeout(180_000)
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
  const centerNav = center.getByRole('navigation', { name: 'Auto Evolve' })
  // Badge counts are part of the accessible name ("Goals 1"), so match by prefix.
  const goalsTab = centerNav.getByRole('button', { name: /^Goals/ })
  const decisionsTab = centerNav.getByRole('button', { name: /^Decisions/ })

  // Overview: the pending proposal is a Needs-you row and both tabs carry the
  // proposal badge. The feed re-polls every 15s; the first snapshot predates
  // setRepoId, so allow one full interval plus slack.
  const rowTimeout = { timeout: 30_000 }
  const needsYouRow = orcaPage.getByTestId('needs-you-goals-proposal')
  await expect(needsYouRow).toBeVisible(rowTimeout)
  await expect(needsYouRow).toContainText('Planner proposes archiving')
  await expect(goalsTab.locator('.ae-pill')).toHaveText('1')
  await expect(decisionsTab.locator('.ae-pill')).toHaveText('1')
  await screenshot(orcaPage, testInfo, '01-overview-needs-you.png')

  // Goals tab: pending-proposal banner above the direction card.
  await goalsTab.click()
  const goals = orcaPage.getByTestId('auto-evolve-goals')
  await expect(goals).toBeVisible()
  const banner = orcaPage.getByTestId('ae-goals-proposal-banner')
  await expect(banner).toBeVisible(rowTimeout)
  await expect(banner).toContainText('New proposal pending')
  const direction = orcaPage.getByTestId('ae-goals-direction')
  await expect(direction).toBeVisible()
  await expect(direction).toContainText('Orca UX quality and swarm reliability')
  await screenshot(orcaPage, testInfo, '02-goals-banner-direction.png')

  // Editor handoff: "Load into editor" seeds the draft proposal, not the
  // committed goals, and the toolbar switches to proposal mode.
  await banner.getByRole('button', { name: 'Load into editor' }).click()
  const idInputs = goals.getByPlaceholder('goal-id')
  await expect(idInputs).toHaveCount(4, rowTimeout)
  // The draft is the proposal's draftGoals: the updated flake title and the
  // added coverage goal are present, the archived tracker goal is absent.
  await expect(idInputs.nth(0)).toHaveValue('flake-free')
  await expect(idInputs.nth(1)).toHaveValue('ae-ranking')
  await expect(idInputs.nth(2)).toHaveValue('docs-refresh')
  await expect(idInputs.nth(3)).toHaveValue('proposal-coverage')
  const titleInputs = goals.getByPlaceholder('Goal title')
  await expect(titleInputs.nth(0)).toHaveValue('Cut e2e flake rate below 1%')
  await expect(titleInputs.nth(3)).toHaveValue(
    'Cover goals-proposal decide path in e2e'
  )
  await screenshot(orcaPage, testInfo, '03-goals-proposal-editor.png')
  await goals.getByRole('button', { name: 'Cancel' }).click()
  await expect(goals.getByRole('button', { name: 'Edit goals' })).toBeVisible()

  // Decisions tab: the same proposal streams as a product-direction card.
  await decisionsTab.click()
  const proposalCard = orcaPage.getByTestId('ae-goals-proposal-card')
  await expect(proposalCard).toBeVisible(rowTimeout)
  await expect(proposalCard).toContainText('Goals evolution proposal')
  await expect(proposalCard).toContainText('Suggested archive')
  await expect(proposalCard).toContainText('Legacy issue tracker metrics')
  await expect(proposalCard).toContainText('Expected rerank preview')
  await expect(proposalCard).toContainText('#410')
  await screenshot(orcaPage, testInfo, '04-decisions-proposal-card.png')

  // Decide: "Adopt as goals.v4" must reach the stub as goals-proposal-decide
  // with the optimistic baseVersion lock, then the card leaves the stream.
  await proposalCard.getByTestId('ae-proposal-accept').click()
  await expect
    .poll(() => {
      try {
        const decidedReq = JSON.parse(
          readFileSync(path.join(STATE_DIR, 'decided-proposal.json'), 'utf8')
        )
        return decidedReq.action === 'goals-proposal-decide' &&
          decidedReq.mode === 'authoritative' &&
          decidedReq.baseVersion === 3 &&
          decidedReq.proposalId === 'prop-20261130-01'
          ? 'ok'
          : ''
      } catch {
        return ''
      }
    })
    .toBe('ok')
  await expect(proposalCard).toHaveCount(0, rowTimeout)

  // Goals tab after adoption: banner is gone, the pending-judge strip shows the
  // adopted proposal's rerank preview until the next collect judge runs.
  await goalsTab.click()
  await expect(banner).toHaveCount(0, rowTimeout)
  const pendingJudge = orcaPage.getByTestId('ae-goals-pending-judge')
  await expect(pendingJudge).toBeVisible(rowTimeout)
  await expect(pendingJudge).toContainText('Adopted goals.v4')
  await expect(pendingJudge).toContainText('Expected rerank preview')
  await screenshot(orcaPage, testInfo, '05-goals-pending-judge.png')

  // Direction card: edit + save round-trips goals-direction-save to the stub,
  // which reflects the new summary back into the next snapshot.
  await direction.getByRole('button', { name: 'Edit direction' }).click()
  const summaryInput = direction.getByLabel('Direction summary')
  await summaryInput.fill(
    'Keep auto-evolve focused on Orca UX quality and swarm reliability; e2e verified.'
  )
  await direction.getByRole('button', { name: 'Save direction' }).click()
  await expect
    .poll(() => {
      try {
        const saved = JSON.parse(
          readFileSync(path.join(STATE_DIR, 'saved-direction.json'), 'utf8')
        )
        return saved.action === 'goals-direction-save' &&
          typeof saved.summary === 'string' &&
          saved.summary.includes('e2e verified')
          ? 'ok'
          : ''
      } catch {
        return ''
      }
    })
    .toBe('ok')
  await expect(direction).toContainText('e2e verified', rowTimeout)
  await screenshot(orcaPage, testInfo, '06-direction-saved.png')
})
