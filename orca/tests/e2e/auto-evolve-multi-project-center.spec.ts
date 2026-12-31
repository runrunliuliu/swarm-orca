import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { openCenter } from './helpers/auto-evolve-sidebar'
import { expect, test } from './helpers/orca-app'

// Issue #768: real-Electron evidence for the multi-project Auto Evolve center.
// The backend stub serves one three-project snapshot; the spec captures the
// all-projects overview, the single-project overview and the decisions stream.
const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'ae-multi-project-e2e-'))
const STATE_DIR = path.join(fixtureDir, 'state')
const STUB_PATH = path.join(fixtureDir, 'center-stub.py')

const STUB_SOURCE = String.raw`
import json, sys, time

now = int(time.time() * 1000)
MIN = 60_000
HOUR = 60 * MIN
DAY = 24 * HOUR

def item(**kw):
    base = dict(
        id='', repo='', project='', issue=0, title='',
        state='Running', kind='notification', reason='', head='bb93224d7260',
        baselineOk=True, authorizationOk=True, budgetOk=True,
    )
    base.update(kw)
    return base

def cmp(benefit, cost, risk):
    return {'benefit': benefit, 'cost': cost, 'risk': risk}

CROSS_DECISION = {
    'key': 'release-train-freeze',
    'question': 'Freeze releases until the migration proof lands?',
    'options': ['freeze', 'continue'],
    'validUntil': now + 2 * DAY,
    'type': 'delivery',
    'impact': 'Blocks unattended merges for affected projects',
    'recommended': 'freeze',
    'comparison': {
        'freeze': cmp('Safer migration ordering', 'Slower delivery', 'Low'),
        'continue': cmp('Keeps velocity', 'Risk of ordering drift', 'Medium'),
    },
    'consequence': 'Applies to the next auto-evolve tick',
    'evidence': 'Two repos share the release train',
    'rollback': 'Choose continue on the next decision',
    'reversibility': 'reversible',
}

PERMISSION_DECISION = {
    'key': 'autofa-terminal-continue',
    'question': 'Continue after the operator handled the terminal prompt?',
    'options': ['continue', 'keep_waiting'],
    'validUntil': now + 2 * DAY,
    'type': 'permission',
    'impact': 'Resumes the blocked AutoFA task',
    'recommended': 'keep_waiting',
    'comparison': {
        'continue': cmp('Unblocks the task', 'Operator takes responsibility', 'Medium'),
        'keep_waiting': cmp('Stays conservative', 'Task stays parked', 'Low'),
    },
    'consequence': 'Resumes only the displayed stage',
    'evidence': 'Terminal prompt was answered manually',
    'rollback': 'Pause the project authorization',
    'reversibility': 'reversible',
}

ITEMS = [
    item(id='review-autofa', repo='autofa', project='AutoFA', issue=118,
         title='fix(broker): correct post-market cancel state machine',
         state='ReadyForReview', kind='review',
         reason='Validation passed; awaiting human review',
         poolId='pool-autofa', agent='devin', modelId='swe-2-flash',
         startedAt=now - 42 * MIN, activityAt=now - 11 * MIN,
         durationMs=31 * MIN * 1000, interventions=0),
    item(id='decision-autofa', repo='autofa', project='AutoFA', issue=121,
         title='Broker cancel prompt answered in terminal',
         state='NeedsDecision', kind='decision',
         reason='Waiting for operator scope decision',
         poolId='pool-autofa', agent='devin', modelId='swe-2-flash',
         startedAt=now - 3 * HOUR, activityAt=now - 25 * MIN,
         durationMs=54 * MIN * 1000, interventions=1,
         decision=PERMISSION_DECISION),
    item(id='decision-swarm', repo='swarm-orca', project='swarm-orca', issue=768,
         title='Release train ordering for shared migration',
         state='NeedsDecision', kind='decision',
         reason='Waiting for release-scope decision',
         poolId='pool-swarm', agent='devin', modelId='swe-2-flash',
         startedAt=now - 3 * HOUR, activityAt=now - 24 * MIN,
         durationMs=51 * MIN * 1000, interventions=1,
         decision=CROSS_DECISION),
    item(id='decision-em', repo='em-discovery', project='em-discovery-agent', issue=44,
         title='Crawler retry budget for release train',
         state='NeedsDecision', kind='decision',
         reason='Waiting for release-scope decision',
         poolId='pool-em', agent='devin', modelId='swe-2-flash',
         startedAt=now - 3 * HOUR, activityAt=now - 23 * MIN,
         durationMs=49 * MIN * 1000, interventions=1,
         decision=CROSS_DECISION),
    item(id='run-autofa', repo='autofa', project='AutoFA', issue=120,
         title='chore(ci): add broker snapshot regression',
         state='Validating', reason='Running verification suite',
         poolId='pool-autofa', agent='devin', modelId='swe-2-flash',
         startedAt=now - 9 * MIN, activityAt=now - 2 * MIN,
         durationMs=7 * MIN * 1000, interventions=0),
    item(id='done-swarm', repo='swarm-orca', project='swarm-orca', issue=745,
         title='fix(swarm): bound checkpoint mailbox retries',
         state='Accepted', merged=True, mergeCommit='cb0c3a64a4d6',
         mergePrUrl='https://github.com/runrunliuliu/swarm-orca/pull/745',
         reason='Merged to main · evidence archived',
         poolId='pool-swarm', agent='devin', modelId='swe-2-flash',
         startedAt=now - 5 * HOUR, activityAt=now - 2 * HOUR,
         durationMs=22 * MIN * 1000, interventions=0),
    item(id='fail-em', repo='em-discovery', project='em-discovery-agent', issue=41,
         title='fix(crawler): retry budget overflow',
         state='Failed', reason='Verification failed: pytest timeout',
         poolId='pool-em', agent='devin', modelId='swe-2-flash',
         startedAt=now - 6 * HOUR, activityAt=now - 4 * HOUR,
         durationMs=18 * MIN * 1000, interventions=2),
]

RUNS = [
    {'repo': 'swarm-orca', 'project': 'swarm-orca', 'startsUsed': 3,
     'maxStarts': 10, 'deadlineAt': now + 3 * DAY, 'paused': False},
    {'repo': 'autofa', 'project': 'AutoFA', 'startsUsed': 5,
     'maxStarts': 10, 'deadlineAt': now + 1 * DAY + 6 * HOUR, 'paused': False},
    {'repo': 'em-discovery', 'project': 'em-discovery-agent', 'startsUsed': 2,
     'maxStarts': 4, 'deadlineAt': now + 12 * HOUR, 'paused': True},
]
STOPS = [
    {'repo': 'em-discovery', 'project': 'em-discovery-agent',
     'code': 'consecutive_failures', 'scope': 'repo',
     'reason': 'Two verification failures paused new dispatch',
     'triggeredAt': now - 2 * HOUR},
]
POLICIES = [
    {'id': 'policy-swarm', 'at': now - 2 * DAY, 'ids': ['decision-swarm'],
     'key': 'release-train-freeze', 'question': CROSS_DECISION['question'],
     'scope': 'project', 'choice': 'freeze', 'grants': ['auto_evolve'],
     'projects': ['swarm-orca'], 'expiresAt': now + 5 * DAY,
     'version': 1, 'revoked': False},
    {'id': 'policy-autofa', 'at': now - 1 * DAY, 'ids': ['decision-autofa'],
     'key': 'autofa-terminal-continue', 'question': PERMISSION_DECISION['question'],
     'scope': 'project', 'choice': 'keep_waiting', 'grants': ['auto_evolve'],
     'projects': ['autofa'], 'expiresAt': now + 4 * DAY,
     'version': 1, 'revoked': False},
]
REPORT = {
    'generatedAt': now - 3 * HOUR,
    'reports': [{
        'repo': 'swarm-orca', 'project': 'swarm-orca',
        'markdown': (
            '#### Auto Evolve morning report\n\n'
            '- Delivered \x602\x60 tasks merged overnight with **80%** zero-touch\n'
            '- Awaiting review: \x601\x60 pull request; Decisions needed: \x602\x60\n\n'
            '| Repo | Delivered | Failed | Zero-touch |\n'
            '| --- | --- | --- | --- |\n'
            '| swarm-orca | 2 | 0 | 80% |\n'
        ),
    }],
}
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
    'stops': STOPS,
    'items': ITEMS,
    'policies': POLICIES,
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
  const cdp = await orcaPage.context().newCDPSession(orcaPage)
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
  const screenshotPath = testInfo.outputPath(name)
  writeFileSync(screenshotPath, Buffer.from(data, 'base64'))
  await testInfo.attach(name, { path: screenshotPath, contentType: 'image/png' })
}

test.afterAll(() => {
  if (process.env.ORCA_E2E_KEEP_FIXTURES !== '1') {
    rmSync(fixtureDir, { recursive: true, force: true })
  }
})

test('multi-project auto evolve center screenshots', async ({ orcaPage }, testInfo) => {
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettings({ uiLanguage: 'en' })
  )
  await openCenter(orcaPage)

  const switcher = orcaPage.getByTestId('auto-evolve-project-switcher')
  const switcherButton = orcaPage.getByRole('button', {
    name: 'Filter Auto Evolve by project'
  })
  await expect(switcher).toBeVisible()
  await expect(switcherButton).toHaveText(/All projects \(3\)/)
  await expect(orcaPage.getByTestId('auto-evolve-needs-you')).toBeVisible()
  await expect(orcaPage.getByText('swarm-orca').first()).toBeVisible()
  await expect(orcaPage.getByText('AutoFA').first()).toBeVisible()
  await expect(orcaPage.getByText('em-discovery-agent').first()).toBeVisible()
  await screenshot(orcaPage, testInfo, 'design-16-multi-project-overview-all.png')

  await switcherButton.click()
  await screenshot(orcaPage, testInfo, 'design-16-multi-project-switcher-open.png')
  await orcaPage.getByRole('menuitem', { name: /AutoFA/ }).click()
  await expect(switcherButton).toHaveText(/AutoFA/)
  await expect(orcaPage.getByTestId('auto-evolve-needs-you')).toBeVisible()
  await expect(
    orcaPage.getByTestId('needs-you-decision').getByText('Continue after the operator handled the terminal prompt?')
  ).toBeVisible()
  await expect(
    orcaPage.getByText('Freeze releases until the migration proof lands?')
  ).toHaveCount(0)
  await screenshot(orcaPage, testInfo, 'design-17-multi-project-overview-single.png')

  await switcherButton.click()
  await orcaPage.getByRole('menuitem', { name: /All projects/ }).click()
  await expect(switcherButton).toHaveText(/All projects \(3\)/)
  const nav = orcaPage.getByRole('navigation', { name: 'Auto Evolve' })
  await nav.getByRole('button', { name: /Decisions/ }).click()
  await expect(orcaPage.getByTestId('decision-stream')).toBeVisible()
  await expect(orcaPage.getByTestId('auto-evolve-rail-decisions-by-project')).toBeVisible()
  const decisionStream = orcaPage.getByTestId('decision-stream')
  await expect(
    decisionStream.getByText('Freeze releases until the migration proof lands?')
  ).toBeVisible()
  await expect(decisionStream.getByText('Across 2 projects')).toBeVisible()
  await expect(
    decisionStream.getByText('Continue after the operator handled the terminal prompt?')
  ).toBeVisible()
  await screenshot(orcaPage, testInfo, 'design-18-multi-project-decisions.png')
})
