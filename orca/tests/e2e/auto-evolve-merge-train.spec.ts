import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import { openCenter } from './helpers/auto-evolve-sidebar'
import { expect, test } from './helpers/orca-app'

// AD9 (issue #717): isolated-data Electron validation of the Merge Train view.
// A python stub is the Center backend (same mechanism as the overview spec), so
// three data cases are switched via a `mode` file with no real services/data.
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

def state_dir():
    for i, arg in enumerate(sys.argv):
        if arg == '--state-dir' and i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    return ''

def mode():
    try:
        return open(os.path.join(state_dir(), 'mode')).read().strip() or 'none'
    except OSError:
        return 'none'

RUN = {'repo': 'swarm-orca', 'project': 'swarm-orca', 'startsUsed': 1,
       'maxStarts': 5, 'deadlineAt': now + DAY, 'paused': False}

def train(m):
    base = {
        'repo': 'swarm-orca', 'targetBranch': 'main', 'mainSha': 'c' * 40,
        'observedAt': now, 'phase': 'idle',
        'guardrails': {'integration': 'pr', 'allowMerge': True,
                       'allowCreatePr': True, 'batchSize': 12,
                       'maxSpeculativeBatches': 1, 'verifierConcurrency': 4},
        'metrics': {'merged': 3, 'queue': 2, 'conflicts': 1},
        'sources': ['auto-evolve'],
        'batches': [{'batchIndex': 0, 'speculative': False,
                     'baseSha': 'a' * 40, 'tipSha': 'b' * 40,
                     'candidates': [{'prIndex': 11}]}],
        'verifierPool': [{'verifierId': 'verifier-1', 'healthy': True,
                          'inUse': False}],
        'ledger': [{'type': 'merge_ok', 'prIndex': 12, 'sourceSha': 'e' * 40}],
    }
    if m == 'disabled-queued':
        base.update(enabled=False, state='disabled', operations=[],
                    batches=[], verifierPool=[],
                    metrics={'merged': None, 'queue': 2, 'conflicts': 1},
                    queue=[{'taskKey': 'a' * 64, 'requestKey': 'rk-10',
                            'generation': 2, 'prIndex': 10,
                            'sourceBranch': 'auto/ten',
                            'reviewedHead': HEX40, 'baseRef': 'main'}],
                    isolated=[{'taskKey': 'b' * 64, 'requestKey': 'rk-9',
                               'generation': 3, 'code': 'merge_conflict',
                               'prIndex': 9, 'conflicts': ['swarm/x.py']}])
    else:
        base.update(
            enabled=True, state='running', paused=False, policyRevision=1,
            queue=[{'taskKey': 'a' * 64, 'requestKey': 'rk-10',
                    'generation': 2, 'prIndex': 10,
                    'sourceBranch': 'auto/ten', 'reviewedHead': HEX40,
                    'baseRef': 'main'}],
            isolated=[{'taskKey': 'b' * 64, 'requestKey': 'rk-9',
                       'generation': 3, 'code': 'merge_conflict',
                       'prIndex': 9, 'conflicts': ['swarm/x.py']}],
            operations=['reconcile', 'pause', 'remove', 'rerun'])
    return base

m = mode()
out = {'runs': [RUN], 'stops': [], 'items': [], 'policies': []}
if m != 'none':
    out['mergeTrain'] = [train(m)]
print(json.dumps(out))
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

test('merge train tab is hidden when unconfigured and ordinary nav is unaffected', async ({
  orcaPage
}) => {
  setMode('none')
  await orcaPage.reload()
  await english(orcaPage)
  await openCenter(orcaPage)
  const nav = orcaPage.getByRole('navigation', { name: 'Auto Evolve' })
  await expect(nav.getByRole('button', { name: /Merge Train/ })).toHaveCount(0)
  await nav.getByRole('button', { name: 'Reviews' }).click()
  await expect(orcaPage.getByTestId('merge-train-view')).toHaveCount(0)
  await nav.getByRole('button', { name: 'Overview' }).click()
  await expect(orcaPage.getByTestId('auto-evolve-metrics')).toBeVisible()
})

test('enabled train renders queue, isolation, guards across theme and width', async ({
  orcaPage
}, testInfo) => {
  setMode('enabled')
  await orcaPage.reload()
  await english(orcaPage)
  await openCenter(orcaPage)
  const nav = orcaPage.getByRole('navigation', { name: 'Auto Evolve' })
  const tab = nav.getByRole('button', { name: /Merge Train/ })
  await expect(tab).toBeVisible()
  await tab.click()
  const view = orcaPage.getByTestId('merge-train-view')
  await expect(view).toBeVisible()
  await expect(view.getByText('Queued', { exact: true })).toBeVisible()
  await expect(view.getByText('PR #10')).toBeVisible()
  await expect(orcaPage.getByTestId('merge-train-isolation-banner')).toContainText(
    'merge_conflict'
  )
  await expect(orcaPage.getByTestId('merge-train-guardrails')).toBeVisible()
  await expect(orcaPage.getByTestId('merge-train-pool')).toBeVisible()
  await expect(orcaPage.getByTestId('merge-train-ledger')).toBeVisible()
  await expect(view.getByRole('button', { name: 'Pause train' })).toBeVisible()

  await screenshot(orcaPage, testInfo, 'merge-train-wide-light.png')
  await orcaPage.evaluate(() =>
    window.__store?.getState().updateSettingsOrThrow({ theme: 'dark' })
  )
  await expect(orcaPage.locator('html')).toHaveClass(/dark/)
  await screenshot(orcaPage, testInfo, 'merge-train-wide-dark.png')
  const wide = orcaPage.viewportSize()
  await orcaPage.setViewportSize({ width: 720, height: 900 })
  await screenshot(orcaPage, testInfo, 'merge-train-narrow-dark.png')
  await orcaPage.setViewportSize(wide ?? { width: 1280, height: 800 })

  // Nav switch away and back (in-place navigation, not a fresh mount).
  await nav.getByRole('button', { name: 'Overview' }).click()
  await expect(view).toHaveCount(0)
  await tab.click()
  await expect(view).toBeVisible()
})

test('a disabled train with a queue keeps the tab visible', async ({ orcaPage }) => {
  setMode('disabled-queued')
  await orcaPage.reload()
  await english(orcaPage)
  await openCenter(orcaPage)
  const nav = orcaPage.getByRole('navigation', { name: 'Auto Evolve' })
  const tab = nav.getByRole('button', { name: /Merge Train/ })
  await expect(tab).toBeVisible()
  await tab.click()
  await expect(orcaPage.getByTestId('merge-train-view')).toBeVisible()
  await expect(orcaPage.getByText('Train disabled')).toBeVisible()
})
