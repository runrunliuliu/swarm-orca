import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'

// Issue #365 E2E: exercises the real Electron renderer, main-process IPC
// whitelist (`snapshot`, `tick-log`, `resume-pool`), trusted
// `ORCA_AUTO_EVOLVE_TICK_LOG` propagation, Tick activity UI, collapsible JSON,
// paused/failed highlights, and explicit-confirmation pool resume.
const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'ae-tick-activity-e2e-'))
const STATE_DIR = path.join(fixtureDir, 'state')
const STUB_PATH = path.join(fixtureDir, 'center-stub.py')
const TICK_LOG_PATH = path.join(fixtureDir, 'tick.log')
mkdirSync(STATE_DIR, { recursive: true })

test.afterAll(() => {
  if (process.env.ORCA_E2E_KEEP_FIXTURES === '1') {
    return
  }
  rmSync(fixtureDir, { recursive: true, force: true })
})

writeFileSync(
  TICK_LOG_PATH,
  `${[
    '2026-12-19T22:50:00Z [tick] starting unattended round',
    JSON.stringify({
      mode: 'execute',
      result: { action: 'no_launch', reason: 'no_candidate' },
      stops: []
    }),
    JSON.stringify({
      mode: 'execute',
      result: { action: 'paused', reason: 'pool_cooldown', issue: 365, poolId: 'pool-alpha' },
      stops: [{ scope: 'pool', target: 'pool-alpha', code: 'pool_cooldown' }]
    }),
    JSON.stringify({
      mode: 'reconcile-only',
      result: { action: 'reconciled', reason: 'reconcile_only' },
      reconciliation: [{ attemptId: 'att-364', completion: { verdict: 'ready' } }]
    })
  ].join('\n')}\n`
)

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
TICK_LOG = arg_value('--tick-log')
RESUMED_MARKER = os.path.join(STATE, 'resumed-pool-alpha')

action = REQ.get('action')

if action == 'tick-log':
    entries = []
    if TICK_LOG and os.path.isfile(TICK_LOG):
        lines = open(TICK_LOG, 'r', encoding='utf-8').read().splitlines()
        for idx, line in enumerate(lines, 1):
            parsed = None
            s = line.strip()
            if s.startswith('{') and s.endswith('}'):
                try:
                    obj = json.loads(s)
                    if isinstance(obj, dict):
                        parsed = obj
                except ValueError:
                    parsed = None
            entries.append({'lineNumber': idx, 'raw': line, 'parsed': parsed})
        print(json.dumps({
            'configured': True,
            'available': True,
            'truncated': False,
            'updatedAt': now - 5_000,
            'error': None,
            'entries': entries,
        }))
    else:
        print(json.dumps({
            'configured': False,
            'available': False,
            'truncated': False,
            'updatedAt': None,
            'error': None,
            'entries': [],
        }))
    sys.exit(0)

if action == 'resume-pool':
    if REQ.get('confirmed') is not True or REQ.get('poolId') != 'pool-alpha':
        sys.exit('pool_not_admitted')
    with open(RESUMED_MARKER, 'w', encoding='utf-8') as f:
        f.write(REQ.get('reason') or 'resumed')

resumed = os.path.isfile(RESUMED_MARKER)
resumed_reason = open(RESUMED_MARKER, 'r', encoding='utf-8').read().strip() if resumed else ''

stops = [
    {
        'repo': 'id:swarm-orca',
        'project': 'runrunliuliu/swarm-orca',
        'code': 'window_below_reserve',
        'scope': 'pool',
        'target': 'pool-beta',
        'reason': '5h quota window remaining below 30% reserve',
        'triggeredAt': now - 45 * MIN,
        'poolAdmitted': False,
        'poolObservedAt': now - 2 * MIN,
    }
]
if not resumed:
    stops.insert(0, {
        'repo': 'id:swarm-orca',
        'project': 'runrunliuliu/swarm-orca',
        'code': 'pool_cooldown',
        'scope': 'pool',
        'target': 'pool-alpha',
        'reason': 'Pool cooldown triggered after transient rate limit',
        'triggeredAt': now - 20 * MIN,
        'poolAdmitted': True,
        'poolObservedAt': now - 1 * MIN,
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
        'reason': 'pool_cooldown',
        'issue': 365,
        'poolId': 'pool-alpha',
        'reconcileSummary': '1 settled',
        'detail': {
            'mode': 'execute',
            'action': 'paused',
            'reason': 'pool_cooldown',
            'issue': 365,
            'poolId': 'pool-alpha',
            'planStatus': 'blocked',
            'launchable': 0,
            'stop': {'scope': 'pool', 'target': 'pool-alpha', 'code': 'pool_cooldown'},
        },
    },
    {
        'id': 'tick-2',
        'repo': 'id:swarm-orca',
        'project': 'runrunliuliu/swarm-orca',
        'at': now - 8 * MIN,
        'mode': 'reconcile-only',
        'action': 'reconciled',
        'kind': 'tick',
        'reason': 'reconcile_only',
        'attemptId': 'att-364',
        'reconcileSummary': '1 reconciled',
        'detail': {
            'mode': 'reconcile-only',
            'action': 'reconciled',
            'reconciledCount': 1,
            'reconciled': [{'attemptId': 'att-364', 'completion': {'verdict': 'ready'}}],
        },
    },
    {
        'id': 'tick-3',
        'repo': 'id:swarm-orca',
        'project': 'runrunliuliu/swarm-orca',
        'at': now - 16 * MIN,
        'mode': 'execute',
        'action': 'launched',
        'kind': 'tick',
        'reason': 'Running',
        'issue': 364,
        'poolId': 'pool-alpha',
        'attemptId': 'att-364',
        'detail': {
            'mode': 'execute',
            'action': 'launched',
            'issue': 364,
            'poolId': 'pool-alpha',
            'state': 'Running',
        },
    },
    {
        'id': 'tick-4',
        'repo': 'id:swarm-orca',
        'project': 'runrunliuliu/swarm-orca',
        'at': now - 30 * MIN,
        'mode': 'execute',
        'action': 'no_launch',
        'kind': 'tick',
        'reason': 'no_candidate',
        'detail': {'mode': 'execute', 'action': 'no_launch', 'reason': 'no_candidate'},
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
        'poolId': 'pool-alpha',
        'detail': {
            'scope': 'pool',
            'target': 'pool-alpha',
            'actor': 'operator',
            'reason': resumed_reason,
            'recoveryBasis': 'pool_admitted:snapshot-e2e.json',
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
    ORCA_AUTO_EVOLVE_CENTER_WORKER: '0',
    ORCA_AUTO_EVOLVE_TICK_LOG: TICK_LOG_PATH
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

test('auto evolve center tick activity, live log tail, and controlled pool resume', async ({
  orcaPage
}, testInfo) => {
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettings({ uiLanguage: 'en', theme: 'light' })
  )
  await openTickActivity(orcaPage)

  // Verify active stops, tick rows, and trusted tick log tail are visible.
  await expect(orcaPage.getByTestId('auto-evolve-active-stops')).toBeVisible()
  await expect(orcaPage.getByTestId('tick-event-paused')).toBeVisible()
  await expect(orcaPage.getByTestId('tick-event-reconciled')).toBeVisible()
  await expect(orcaPage.getByTestId('tick-event-launched')).toBeVisible()
  await expect(orcaPage.getByTestId('tick-event-no_launch')).toBeVisible()
  await expect(orcaPage.getByTestId('auto-evolve-tick-log')).toContainText(
    'starting unattended round'
  )
  // Only the admitted pool stop offers Resume pool.
  await expect(orcaPage.getByRole('button', { name: 'Resume pool' })).toHaveCount(1)

  await screenshot(orcaPage, testInfo, '01-scenario-tick-activity-light.png')

  // Dark theme capture.
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'dark' })
  )
  await expect(orcaPage.locator('html')).toHaveClass(/dark/)
  await screenshot(orcaPage, testInfo, '02-scenario-tick-activity-dark.png')

  // Back to light theme, expand JSON details on paused tick & JSONL log line.
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'light' })
  )
  await orcaPage.getByTestId('tick-event-paused').getByRole('button', { name: 'Details' }).click()
  await expect(orcaPage.getByText('"planStatus": "blocked"')).toBeVisible()
  await orcaPage
    .getByTestId('auto-evolve-tick-log')
    .getByRole('button', { name: 'JSON' })
    .first()
    .click()
  await screenshot(orcaPage, testInfo, '03-scenario-tick-json-expanded.png')

  // Explicit confirmation flow for resuming the admitted pool stop.
  await orcaPage.getByRole('button', { name: 'Resume pool' }).click()
  await expect(orcaPage.getByRole('button', { name: 'Confirm resume' })).toBeVisible()
  await screenshot(orcaPage, testInfo, '04-scenario-pool-resume-confirm.png')

  await orcaPage.getByRole('button', { name: 'Confirm resume' }).click()
  await expect(orcaPage.getByTestId('tick-event-resumed')).toBeVisible()
  await expect(orcaPage.getByTestId('active-stop-pool-pool-alpha')).toHaveCount(0)
  await expect(orcaPage.getByTestId('active-stop-pool-pool-beta')).toBeVisible()
  await screenshot(orcaPage, testInfo, '05-scenario-pool-resumed.png')
})
