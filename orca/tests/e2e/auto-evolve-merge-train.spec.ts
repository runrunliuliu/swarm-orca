import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  readFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { openCenter } from './helpers/auto-evolve-sidebar'
import { expect, test } from './helpers/orca-app'

// AD9 (issue #717): isolated-data Electron validation of the Merge Train view.
// A python stub is the Center backend (same mechanism as the overview spec), so
// data cases are switched via a `mode` file with no real services/data.
const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'ae-train-e2e-'))
const STATE_DIR = path.join(fixtureDir, 'state')
const STUB_PATH = path.join(fixtureDir, 'train-center-stub.py')
const SHOT_DIR = process.env.ORCA_E2E_TRAIN_SHOTS?.trim() || path.join(fixtureDir, 'shots')
mkdirSync(STATE_DIR, { recursive: true })
mkdirSync(SHOT_DIR, { recursive: true })

test.afterAll(() => {
  if (process.env.ORCA_E2E_KEEP_FIXTURES === '1') {
    return
  }
  rmSync(fixtureDir, { recursive: true, force: true })
})

const STUB_SOURCE = String.raw`
import json, os, sys, time

now = int(time.time() * 1000)
DAY = 24 * 60 * 60 * 1000
HEX40 = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'

def arg(name):
    for i, a in enumerate(sys.argv):
        if a == name and i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    return ''

STATE = arg('--state-dir')

def read(name):
    try:
        return open(os.path.join(STATE, name)).read().strip()
    except OSError:
        return ''

def write(name, value):
    with open(os.path.join(STATE, name), 'w') as handle:
        handle.write(value)

RUN = {'repo': 'swarm-orca', 'project': 'swarm-orca', 'startsUsed': 1,
       'maxStarts': 5, 'deadlineAt': now + DAY, 'paused': False}

def train(repo, branch, *, isolated, merged, queue, verifier, paused):
    ops = ['reconcile', 'remove', 'rerun']
    ops.insert(1, 'resume' if paused else 'pause')
    return {
        'repo': repo, 'targetBranch': branch, 'mainSha': 'c' * 40,
        'observedAt': now, 'phase': 'idle', 'policyRevision': 1,
        'enabled': True, 'state': 'paused' if paused else 'running', 'paused': paused,
        'guardrails': {'integration': 'pr', 'allowMerge': True,
                       'allowCreatePr': True, 'batchSize': 12,
                       'maxSpeculativeBatches': 1, 'verifierConcurrency': 4},
        'metrics': {'merged': merged, 'queue': queue, 'conflicts': isolated},
        'sources': ['auto-evolve'],
        'queue': [{'taskKey': 'a' * 64, 'requestKey': 'rk-' + branch,
                   'generation': 2, 'prIndex': 10, 'sourceBranch': 'auto/ten',
                   'reviewedHead': HEX40, 'baseRef': branch}],
        'isolated': [{'taskKey': ('b' * 64), 'requestKey': 'rk-iso-' + str(i),
                      'generation': 3, 'code': 'merge_conflict',
                      'prIndex': 9 - i, 'conflicts': ['swarm/x.py']}
                     for i in range(isolated)],
        'batches': [{'batchIndex': 0, 'speculative': False,
                     'baseSha': 'a' * 40, 'tipSha': 'b' * 40,
                     'candidates': [{'prIndex': 11}]}],
        'verifierPool': [{'verifierId': verifier, 'healthy': True, 'inUse': False}],
        'ledger': [{'type': 'merge_ok', 'prIndex': 12, 'sourceSha': 'e' * 40}],
        'operations': ops,
    }

def snapshot(mode):
    paused = read('train-paused') == '1'
    out = {'runs': [dict(RUN, paused=read('global-paused') == '1')],
           'stops': [], 'items': [], 'policies': []}
    if mode == 'enabled':
        out['mergeTrain'] = [train('id:repo-a', 'main', isolated=1, merged=3,
                                   queue=2, verifier='verifier-a', paused=paused)]
    elif mode == 'two':
        out['mergeTrain'] = [
            train('id:repo-a', 'main', isolated=1, merged=3, queue=2,
                  verifier='verifier-a', paused=False),
            train('id:repo-b', 'release', isolated=2, merged=1, queue=5,
                  verifier='verifier-b', paused=False),
        ]
    elif mode == 'disabled-queued':
        out['mergeTrain'] = [{
            'repo': 'id:repo-a', 'targetBranch': 'main', 'enabled': False,
            'state': 'disabled', 'operations': [], 'metrics': {'queue': 2},
            'queue': [{'taskKey': 'a' * 64, 'requestKey': 'rk-10', 'generation': 2,
                       'prIndex': 10, 'sourceBranch': 'auto/ten',
                       'reviewedHead': HEX40, 'baseRef': 'main'}],
            'isolated': [{'taskKey': 'b' * 64, 'requestKey': 'rk-9', 'generation': 3,
                          'code': 'merge_conflict', 'prIndex': 9,
                          'conflicts': ['swarm/x.py']}],
        }]
    return out

request = {}
raw = arg('--request')
if raw:
    try:
        request = json.loads(raw)
    except Exception:
        request = {}
    with open(os.path.join(STATE, 'requests.log'), 'a') as handle:
        handle.write(raw + '\n')

if request.get('action') == 'merge-train':
    op = request.get('op')
    if op == 'pause':
        write('train-paused', '1')
    elif op == 'resume':
        try:
            os.unlink(os.path.join(STATE, 'train-paused'))
        except OSError:
            pass
elif request.get('action') == 'pause':
    write('global-paused', '1')

print(json.dumps(snapshot(read('mode') or 'none')))
`

writeFileSync(STUB_PATH, STUB_SOURCE)

test.use({
  orcaAppExtraEnv: {
    ORCA_AUTO_EVOLVE_CENTER: STUB_PATH,
    ORCA_AUTO_EVOLVE_STATE_DIRS: STATE_DIR,
    ORCA_AUTO_EVOLVE_CENTER_WORKER: '0'
  }
})

function setMode(mode: string): void {
  writeFileSync(path.join(STATE_DIR, 'mode'), `${mode}\n`)
  const paused = path.join(STATE_DIR, 'train-paused')
  if (existsSync(paused)) unlinkSync(paused)
}

async function english(page: Page): Promise<void> {
  await page.evaluate(() =>
    window.__store?.getState().updateSettings({ uiLanguage: 'en' })
  )
}

async function screenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(SHOT_DIR, name)
  writeFileSync(file, Buffer.from(data, 'base64'))
  await testInfo.attach(name, { path: file, contentType: 'image/png' })
}

const trainTab = (page: Page) =>
  page.getByRole('navigation', { name: 'Auto Evolve' }).getByRole('button', { name: /Merge Train/ })

test('tab hidden when unconfigured; ordinary nav unaffected', async ({ orcaPage }) => {
  setMode('none')
  await orcaPage.reload()
  await english(orcaPage)
  await openCenter(orcaPage)
  await expect(trainTab(orcaPage)).toHaveCount(0)
  await orcaPage
    .getByRole('navigation', { name: 'Auto Evolve' })
    .getByRole('button', { name: 'Reviews' })
    .click()
  await expect(orcaPage.getByTestId('merge-train-view')).toHaveCount(0)
  await orcaPage
    .getByRole('navigation', { name: 'Auto Evolve' })
    .getByRole('button', { name: 'Overview' })
    .click()
  await expect(orcaPage.getByTestId('auto-evolve-metrics')).toBeVisible()
  // Ordinary delivery/settings entry stays reachable with no Merge Train.
  const nav = orcaPage.getByRole('navigation', { name: 'Auto Evolve' })
  await nav.getByRole('button', { name: 'Settings' }).click()
  await orcaPage.getByRole('menuitem', { name: 'Delivery' }).click()
  await expect(orcaPage.getByTestId('auto-evolve-delivery-settings')).toBeVisible()
})

test('enabled train renders; wide/narrow light/dark; nav away/back', async ({ orcaPage }, testInfo) => {
  setMode('enabled')
  await orcaPage.reload()
  await english(orcaPage)
  await openCenter(orcaPage)
  await expect(trainTab(orcaPage)).toBeVisible()
  await trainTab(orcaPage).click()
  const view = orcaPage.getByTestId('merge-train-view')
  await expect(view).toBeVisible()
  await expect(view.getByText('Queued', { exact: true })).toBeVisible()
  await expect(view.getByText('PR #10')).toBeVisible()
  await expect(orcaPage.getByTestId('merge-train-isolation-banner')).toContainText('merge_conflict')
  await expect(orcaPage.getByTestId('merge-train-guardrails')).toBeVisible()
  await expect(orcaPage.getByTestId('merge-train-pool')).toBeVisible()
  await expect(orcaPage.getByTestId('merge-train-ledger')).toBeVisible()

  await screenshot(orcaPage, testInfo, 'merge-train-wide-light.png')
  const wide = orcaPage.viewportSize()
  await orcaPage.setViewportSize({ width: 720, height: 900 })
  await screenshot(orcaPage, testInfo, 'merge-train-narrow-light.png')
  await orcaPage.evaluate(() => window.__store?.getState().updateSettingsOrThrow({ theme: 'dark' }))
  await expect(orcaPage.locator('html')).toHaveClass(/dark/)
  await screenshot(orcaPage, testInfo, 'merge-train-narrow-dark.png')
  await orcaPage.setViewportSize(wide ?? { width: 1280, height: 800 })
  await screenshot(orcaPage, testInfo, 'merge-train-wide-dark.png')
  writeFileSync(
    path.join(SHOT_DIR, 'shots-meta.json'),
    JSON.stringify(
      {
        wide: wide ?? { width: 1280, height: 800 },
        narrow: { width: 720, height: 900 },
        themes: ['light', 'dark'],
        design: 'design-12-merge-train; deviations: read-only ops (M3), historical batch/pool label, no drag-reorder'
      },
      null,
      2
    )
  )

  const nav = orcaPage.getByRole('navigation', { name: 'Auto Evolve' })
  await nav.getByRole('button', { name: 'Overview' }).click()
  await expect(view).toHaveCount(0)
  await trainTab(orcaPage).click()
  await expect(view).toBeVisible()
})

test('a disabled train with a queue keeps the tab visible', async ({ orcaPage }) => {
  setMode('disabled-queued')
  await orcaPage.reload()
  await english(orcaPage)
  await openCenter(orcaPage)
  await expect(trainTab(orcaPage)).toBeVisible()
  await trainTab(orcaPage).click()
  await expect(orcaPage.getByTestId('merge-train-view')).toBeVisible()
  await expect(orcaPage.getByText('Train disabled')).toBeVisible()
})

test('deep link opens the train view and Back returns to tasks', async ({ orcaPage }) => {
  setMode('enabled')
  await orcaPage.reload()
  await english(orcaPage)
  // Deep-link straight into the train sub-view with an explicit return origin.
  await orcaPage.evaluate(() =>
    window.__store?.getState().openAutoEvolvePage({
      view: 'train',
      returnLocation: {
        view: 'tasks',
        worktreeId: null,
        tabType: 'terminal',
        terminalTabId: null,
        terminalLeafId: null,
        label: null
      }
    })
  )
  await expect(orcaPage.getByTestId('merge-train-view')).toBeVisible()
  const back = orcaPage.getByTestId('auto-evolve-return-origin')
  await expect(back).toBeVisible()
  await back.click()
  await expect(orcaPage.getByTestId('auto-evolve-center')).toHaveCount(0)
  await expect(
    orcaPage.locator('[data-contextual-tour-target="sidebar-tasks"]')
  ).toHaveAttribute('aria-current', 'page')
})

test('switching target branch updates metrics, badge and verifier pool', async ({ orcaPage }) => {
  setMode('two')
  await orcaPage.reload()
  await english(orcaPage)
  await openCenter(orcaPage)
  await expect(trainTab(orcaPage)).toContainText('1') // repo-a has 1 isolated
  await trainTab(orcaPage).click()
  const view = orcaPage.getByTestId('merge-train-view')
  await expect(view).toBeVisible()
  await expect(orcaPage.getByRole('combobox')).toHaveValue('id:repo-a::main')
  await expect(orcaPage.getByTestId('merge-train-pool')).toContainText('verifier-a')

  await orcaPage.getByRole('combobox').selectOption({ index: 1 })
  await expect(orcaPage.getByRole('combobox')).toHaveValue('id:repo-b::release')
  await expect(orcaPage.getByTestId('merge-train-pool')).toContainText('verifier-b')
  await expect(orcaPage.getByTestId('merge-train-metric-queued')).toHaveText('5')
  await expect(trainTab(orcaPage)).toContainText('2') // repo-b has 2 isolated
})

test('train pause and global Pause-new-tasks are independent (distinct IPC, persisted states)', async ({
  orcaPage
}) => {
  setMode('enabled')
  await orcaPage.reload()
  await english(orcaPage)
  const reqLog = path.join(STATE_DIR, 'requests.log')
  const trainMarker = path.join(STATE_DIR, 'train-paused')
  const globalMarker = path.join(STATE_DIR, 'global-paused')
  await openCenter(orcaPage)
  await trainTab(orcaPage).click()
  const view = orcaPage.getByTestId('merge-train-view')
  await expect(view).toBeVisible()

  // Direction A: train pause persists; the global scheduler is not paused.
  await view.getByRole('button', { name: 'Pause train' }).click()
  await expect(view.getByText('Train paused')).toBeVisible()
  await expect(view.getByRole('button', { name: 'Resume train' })).toBeVisible()
  await expect.poll(() => existsSync(trainMarker)).toBe(true)
  expect(existsSync(globalMarker)).toBe(false)
  const afterTrain = existsSync(reqLog) ? readFileSync(reqLog, 'utf8') : ''
  expect(afterTrain).toMatch(/"action":\s*"merge-train"/)
  expect(afterTrain).not.toMatch(/"action":\s*"pause"/)

  // Direction B: global "Pause new tasks" through the real IPC request; the
  // train's paused state is untouched (independent), and both requests differ.
  await orcaPage.evaluate(async () => {
    const api = (
      window as unknown as {
        api: { autoEvolveCenter: { request: (r: unknown) => Promise<unknown> } }
      }
    ).api
    await api.autoEvolveCenter.request({ action: 'pause' })
  })
  await expect.poll(() => existsSync(globalMarker)).toBe(true)
  expect(existsSync(trainMarker)).toBe(true)
  const afterGlobal = readFileSync(reqLog, 'utf8')
  expect(afterGlobal).toMatch(/"action":\s*"merge-train"/)
  expect(afterGlobal).toMatch(/"action":\s*"pause"/)
})
