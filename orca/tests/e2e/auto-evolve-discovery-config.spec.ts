import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'
import { getGoldenStubAgentLaunchEnv } from './helpers/golden-stub-agent'

const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'ae-live-e2e-'))
const STATE_DIR = path.join(fixtureDir, 'state')
const CENTER_STUB_PATH = path.join(fixtureDir, 'center-stub.py')
const LIVE_STUB_PATH = path.join(fixtureDir, 'live-config-stub.py')
const stubReportDir = path.join(fixtureDir, 'agent-reports')
mkdirSync(STATE_DIR, { recursive: true })

test.afterAll(() => {
  if (process.env.ORCA_E2E_KEEP_FIXTURES === '1') {
    return
  }
  rmSync(fixtureDir, { recursive: true, force: true })
})

const CENTER_STUB_SOURCE = String.raw`
import json
print(json.dumps({'runs': [], 'stops': [], 'items': [], 'policies': []}))
`

const LIVE_STUB_SOURCE = String.raw`
import json, sys, time

now = int(time.time() * 1000)
MIN = 60_000
DAY = 24 * 60 * MIN

def cost(value):
    return {'value': value, 'unit': 'minutes', 'basis': 'estimate'}

AUTHORIZATION = {
    'repo': 'runrunliuliu/swarm-orca',
    'enabled': True,
    'paused': False,
    'authorizedAt': now - 30 * DAY,
    'expiresAt': now + 60 * DAY,
    'dailyCap': 2,
    'kinds': {'failure': True, 'efficiency': True},
}

CONFIG = {
    'schemaVersion': 1,
    'paused': False,
    'authorization': AUTHORIZATION,
    'github': {'repo': 'runrunliuliu/swarm-orca'},
    'reviewer': {
        'agent': 'codex',
        'model': None,
        'reasoningEffort': 'high',
        'timeoutSeconds': 300,
        'rounds': 2,
        'maxRevisions': 2,
        'command': [
            '/usr/bin/python3', '-B',
            '/opt/swarm/auto_evolve_reviewer_adapter.py',
            '--agent', 'codex', '--reasoning-effort', 'high',
            '--timeout-seconds', '300', '--rounds', '2', '--max-revisions', '2',
        ],
    },
    'efficiency': {
        'policy': {
            'version': '1', 'period': '7d', 'primaryMetric': 'time',
            'unit': 'minutes', 'floor': 30, 'conversion': None,
        },
        'newCosts': {
            'development': cost(30),
            'analysis': cost(5),
            'review': cost(10),
            'maintenance': cost(5),
        },
        'qualityRisk': {
            'verificationPlan': [
                'Run the focused regression tests for the touched module.',
                'Compare baseline and candidate metrics for no quality decline.',
            ],
            'checks': {
                'acceptanceCriteria': True,
                'relatedRegression': True,
                'noQualityDecline': True,
            },
        },
    },
    'triage': {
        'labels': ['auto-discovered', 'needs-triage'],
        'requireTriaged': True,
    },
    'sources': {
        'sessionRoots': {
            'pi': ['~/.pi/agent/sessions'],
            'codex': ['~/work/codex-sessions'],
            'codex-ark': [],
            'trae': [],
            'agy': [],
            'devin': ['~/.local/share/devin/cli/transcripts'],
        },
        'discoverSessions': True,
        'sessionScope': 'repository',
        'allowedRepos': ['runrunliuliu/swarm-orca'],
    },
}

def source(agent, effective, count, status='ok', missing=()):
    return {
        'agent': agent,
        'configured': [] if agent != 'codex' else ['~/work/codex-sessions'],
        'effective': effective,
        'defaultUsed': agent != 'codex',
        'roots': [
            {'path': entry, 'exists': entry not in missing, 'default': True}
            for entry in effective
        ],
        'missing': list(missing),
        'sessionCount': count,
        'status': status,
    }

SOURCES = [
    source('pi', ['~/.pi/agent/sessions'], 12),
    source('codex', ['~/work/codex-sessions', '~/.codex/sessions'], 42),
    source('codex-ark', ['~/.codex-ark/sessions'], 18),
    source('trae', ['~/.trae/cli/sessions'], 9),
    source('agy', ['~/.gemini/antigravity-cli/brain'], 4),
    source(
        'devin',
        ['~/.local/share/devin/cli/transcripts'],
        0,
        'missing',
        ['~/.local/share/devin/cli/transcripts'],
    ),
]

RUN = {
    'runId': 'run-20261218-1',
    'at': now - 12 * MIN,
    'mode': 'execute',
    'outcome': 'ok',
    'targetRepo': 'runrunliuliu/swarm-orca',
    'canCreateIssues': True,
    'failureReason': None,
    'refusalReasons': [],
    'agents': [
        {
            'agent': 'codex',
            'sessions': 42,
            'observedOnly': 6,
            'ledgerLinked': 31,
            'hits': 2,
            'refusals': [{'reason': 'net_benefit_below_floor', 'count': 1}],
            'status': 'hits',
        },
        {
            'agent': 'codex-ark',
            'sessions': 18,
            'observedOnly': 2,
            'ledgerLinked': 12,
            'hits': 0,
            'refusals': [],
            'status': 'no_hits',
        },
        {
            'agent': 'devin',
            'sessions': 0,
            'observedOnly': 0,
            'ledgerLinked': 0,
            'hits': 0,
            'refusals': [],
            'status': 'no_input',
            'note': 'Directory missing · no input (collection gap, not no-hit)',
        },
    ],
    'pendingManual': 3,
    'receiptUnknown': 0,
    'recovered': 1,
    'issues': [
        {'number': 347, 'url': 'https://github.com/runrunliuliu/swarm-orca/issues/347'},
        {'number': 348, 'url': 'https://github.com/runrunliuliu/swarm-orca/issues/348'},
    ],
}

SNAPSHOT = {
    'configured': True,
    'config': CONFIG,
    'meta': {
        'authorization': {
            'state': 'active',
            'effective': True,
            'remainingDays': 60,
            'expiresAt': now + 60 * DAY,
            'authorizedAt': now - 30 * DAY,
        },
        'usage': {
            'day': '2026-12-18', 'used': 1, 'failure': 1, 'efficiency': 0,
            'cap': 2, 'remaining': 1,
        },
        'repo': 'runrunliuliu/swarm-orca',
        'sources': SOURCES,
        'grossThreshold': 80,
        'costsKnown': True,
        'formula': 'net = verified savings in period - (development + analysis + review + maintenance)',
        'hostConfigName': 'auto-evolve-host.json',
    },
    'recent': {'runs': [RUN], 'latest': RUN},
}

def check(cid, status, title, detail=''):
    return {'id': cid, 'status': status, 'title': title, 'detail': detail}

VALIDATION = {
    'ok': False,
    'checks': [
        check('config', 'ok', 'Live configuration is valid'),
        check('sources', 'ok', 'Session roots readable',
              'pi 12 sessions, codex 42 sessions, codex-ark 18 sessions, trae 9 sessions, agy 4 sessions; missing: devin'),
        check('source:devin', 'warn', 'devin session directory missing',
              'Not blocking; default discovery range is used when available.'),
        check('baseline', 'ok', 'Ledger baseline and redaction scan passed',
              '31 ledger task(s) readable.'),
        check('authorization', 'ok', 'Publishing authorization valid and not expired',
              'Target runrunliuliu/swarm-orca · 60 day(s) remaining.'),
        check('reviewer', 'ok', 'Reviewer available',
              'codex · reasoning high · 300s'),
        check('efficiency', 'ok', 'Efficiency net-benefit policy',
              'Floor 30 minutes/week · required gross benefit >= 80 minutes'),
        check('quality', 'ok', 'Quality verification plan',
              '2 step(s) submitted with the draft'),
        check('triage', 'ok', 'New issues require triage',
              'auto-discovered / needs-triage; scheduler excludes until triaged'),
        check('github', 'blocked', 'GitHub labels missing', 'auto-discovered, needs-triage'),
    ],
    'blockers': [
        check('github', 'blocked', 'GitHub labels missing', 'auto-discovered, needs-triage'),
    ],
    'warnings': [
        check('source:devin', 'warn', 'devin session directory missing',
              'Not blocking; default discovery range is used when available.'),
    ],
    'checkedAt': now,
}

request = {'action': 'snapshot'}
for i, arg in enumerate(sys.argv):
    if arg == '--request' and i + 1 < len(sys.argv):
        try:
            request = json.loads(sys.argv[i + 1])
        except ValueError:
            pass
        break

action = request.get('action', 'snapshot')
if action == 'validate':
    print(json.dumps({'status': 'ok', 'snapshot': SNAPSHOT, 'validation': VALIDATION}))
elif action == 'run':
    print(json.dumps({'status': 'ok', 'snapshot': SNAPSHOT, 'run': RUN}))
else:
    print(json.dumps({'status': 'ok', 'snapshot': SNAPSHOT}))
`

writeFileSync(CENTER_STUB_PATH, CENTER_STUB_SOURCE)
writeFileSync(LIVE_STUB_PATH, LIVE_STUB_SOURCE)

test.use({
  orcaAppExtraEnv: {
    ORCA_AUTO_EVOLVE_CENTER: CENTER_STUB_PATH,
    ORCA_AUTO_EVOLVE_STATE_DIRS: STATE_DIR,
    ORCA_AUTO_EVOLVE_LIVE_CONFIG: LIVE_STUB_PATH,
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

async function openDiscovery(orcaPage: Page): Promise<void> {
  await orcaPage.evaluate(() => window.__store?.getState().setActiveView('tasks'))
  await expect(orcaPage.getByTestId('auto-evolve-entry-bar')).toBeVisible()
  await orcaPage
    .getByTestId('auto-evolve-entry-bar')
    .getByRole('button', { name: /Auto Evolve/ })
    .click()
  await expect(orcaPage.getByTestId('auto-evolve-center')).toBeVisible()
  // #718: low-frequency configuration moved under the Settings menu.
  const centerNav = orcaPage.getByRole('navigation', { name: 'Auto Evolve' })
  await centerNav.getByRole('button', { name: 'Settings' }).click()
  await orcaPage.getByRole('menuitem', { name: 'Discovery & filing' }).click()
  await expect(orcaPage.getByTestId('auto-evolve-discovery')).toBeVisible()
  await expect(orcaPage.getByText('Auto discovery & issue filing')).toBeVisible()
  await expect(orcaPage.getByText('Authorized · not paused')).toBeVisible()
}

test('auto evolve discovery & filing config screenshots', async ({ orcaPage }, testInfo) => {
  test.setTimeout(120_000)
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettings({ uiLanguage: 'en' })
  )
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'light' })
  )
  await openDiscovery(orcaPage)

  await expect(orcaPage.getByText('Required gross benefit >= 30 + (30 + 5 + 10 + 5) = 80 minutes/period', { exact: false })).toBeVisible()
  await screenshot(orcaPage, testInfo, 'discovery-light.png')

  await orcaPage.getByRole('button', { name: 'Validate config', exact: true }).click()
  await expect(orcaPage.getByText('1 blocked · 1 hints')).toBeVisible()
  await expect(orcaPage.getByText('GitHub labels missing')).toBeVisible()
  await screenshot(orcaPage, testInfo, 'discovery-validated-light.png')

  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'dark' })
  )
  await expect(orcaPage.locator('html')).toHaveClass(/dark/)
  await screenshot(orcaPage, testInfo, 'discovery-validated-dark.png')

  // Scroll the left config column to the lower panels (quality, sources, actions).
  await orcaPage.locator('.ae-disc-col').evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await screenshot(orcaPage, testInfo, 'discovery-lower-dark.png')
})
