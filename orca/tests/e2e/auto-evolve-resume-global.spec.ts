import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'

// Issue #499 E2E: a resumable global stop card offers Resume, a non-resumable
// one does not, and confirming runs the resume-global IPC action which the
// stub records and reflects by dropping the stop and emitting a resumed tick.
const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'ae-resume-global-e2e-'))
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

def arg_value(flag):
    for i, arg in enumerate(sys.argv):
        if arg == flag and i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    return ''

STATE = arg_value('--state-dir')
REQ = json.loads(arg_value('--request') or '{}')
RESUMED_MARKER = os.path.join(STATE, 'resumed-global')

action = REQ.get('action')

if action == 'resume-global':
    if REQ.get('confirmed') is not True or not REQ.get('repo'):
        sys.exit('confirmation_required')
    if (REQ.get('target') or '') != '':
        sys.exit('no_active_stop')
    with open(RESUMED_MARKER, 'w', encoding='utf-8') as f:
        f.write(REQ.get('reason') or 'resumed')

resumed = os.path.isfile(RESUMED_MARKER)
resumed_reason = open(RESUMED_MARKER, 'r', encoding='utf-8').read().strip() if resumed else ''

stops = [
    {
        'repo': 'id:swarm-orca',
        'project': 'runrunliuliu/swarm-orca',
        'code': 'authorization_expired',
        'scope': 'global',
        'target': 'auth-exp',
        'reason': 'night authorization expired',
        'triggeredAt': now - 40 * MIN,
    },
]
if not resumed:
    stops.insert(0, {
        'repo': 'id:swarm-orca',
        'project': 'runrunliuliu/swarm-orca',
        'code': 'user_pause',
        'scope': 'global',
        'target': '',
        'reason': 'decision_center',
        'triggeredAt': now - 20 * MIN,
        'resumable': True,
    })

ticks = [
    {
        'id': 'tick-1',
        'repo': 'id:swarm-orca',
        'project': 'runrunliuliu/swarm-orca',
        'at': now - 2 * MIN,
        'mode': 'execute',
        'action': 'paused',
        'kind': 'tick',
        'reason': 'user_pause',
        'detail': {
            'mode': 'execute',
            'action': 'paused',
            'reason': 'user_pause',
            'stop': {'scope': 'global', 'target': '', 'code': 'user_pause'},
        },
    },
]

if resumed:
    ticks.insert(0, {
        'id': 'tick-resumed',
        'repo': 'id:swarm-orca',
        'project': 'runrunliuliu/swarm-orca',
        'at': now - 1_000,
        'mode': 'scheduler',
        'action': 'resumed',
        'kind': 'resumed',
        'reason': resumed_reason,
        'detail': {
            'scope': 'global',
            'target': '',
            'actor': 'operator',
            'reason': resumed_reason,
            'recoveryBasis': 'operator_confirmed:user_pause',
        },
    })

print(json.dumps({
    'runs': [{
        'repo': 'id:swarm-orca',
        'project': 'runrunliuliu/swarm-orca',
        'startsUsed': 2,
        'maxStarts': 5,
        'deadlineAt': now + 6 * HOUR,
        'paused': len(stops) > 0,
    }],
    'stops': stops,
    'items': [],
    'policies': [],
    'ticks': ticks,
}))
`

writeFileSync(STUB_PATH, STUB_SOURCE)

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
  const evidenceDir = process.env.ORCA_E2E_EVIDENCE_DIR
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true })
    writeFileSync(path.join(evidenceDir, name), Buffer.from(data, 'base64'))
  }
}

async function openTickActivity(orcaPage: Page): Promise<void> {
  await orcaPage.evaluate(() => window.__store?.getState().setActiveView('tasks'))
  await expect(orcaPage.getByTestId('auto-evolve-entry-bar')).toBeVisible()
  await orcaPage
    .getByTestId('auto-evolve-entry-bar')
    .getByRole('button', { name: /Auto Evolve/ })
    .click()
  await expect(orcaPage.getByTestId('auto-evolve-center')).toBeVisible()
  await orcaPage.getByRole('button', { name: 'Tick activity' }).click()
  await expect(orcaPage.getByTestId('auto-evolve-tick-activity')).toBeVisible()
}

test('auto evolve center global stop resume', async ({ orcaPage }, testInfo) => {
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettings({ uiLanguage: 'en', theme: 'light' })
  )
  await openTickActivity(orcaPage)

  // Both global stops render; only the resumable one offers Resume.
  await expect(orcaPage.getByTestId('auto-evolve-active-stops')).toBeVisible()
  await expect(orcaPage.getByTestId('active-stop-global-all')).toBeVisible()
  await expect(orcaPage.getByTestId('active-stop-global-auth-exp')).toBeVisible()
  await expect(orcaPage.getByRole('button', { name: 'Resume' })).toHaveCount(1)
  await screenshot(orcaPage, testInfo, '01-global-stops-resumable.png')

  // Confirm flow: reason input, then the resume-global action lands.
  await orcaPage.getByRole('button', { name: 'Resume' }).click()
  await expect(orcaPage.getByRole('button', { name: 'Confirm resume' })).toBeVisible()
  await screenshot(orcaPage, testInfo, '02-global-resume-confirm.png')

  await orcaPage.getByRole('button', { name: 'Confirm resume' }).click()
  await expect(orcaPage.getByTestId('tick-event-resumed')).toBeVisible()
  await expect(orcaPage.getByTestId('active-stop-global-all')).toHaveCount(0)
  // The non-resumable stop is untouched by the resume.
  await expect(orcaPage.getByTestId('active-stop-global-auth-exp')).toBeVisible()
  await screenshot(orcaPage, testInfo, '03-global-resumed.png')
})
