import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, TestInfo } from '@stablyai/playwright-test'
import type { RuntimeWorktreeCreateResult } from '../../src/shared/runtime-worktree-contracts'
import { expect, test } from './helpers/orca-app'
import { getGoldenStubAgentLaunchEnv } from './helpers/golden-stub-agent'
import { launchHeadlessPairedRuntimeHost, type HeadlessPairedRuntimeHost } from './helpers/headless-paired-runtime-host'
import { launchPairedElectronClient, type PairedElectronClient } from './helpers/paired-electron-client'
import { startRecording, type RecordingArtifact } from './helpers/sim-remote/recorder'
import { ensureTerminalVisible, waitForSessionReady } from './helpers/store'
import { worktreeRowSurface } from './worktree-row-locators'

/**
 * Issue #88: a delivery from a paired client must reach the agent the *host* created.
 *
 * Why this is a separate spec from `task-workbench-deliver-prompt-submit.spec.ts`: that one runs
 * client and host in one app (the local terminal route). Here the client has no local agent tab at
 * all: `launchAgentInWebHostTab` sends a client-prepared command to a real headless `--serve` host,
 * the host creates the PTY, and the client is the only thing that can paste the instruction into it.
 * That is the topology the issue reports, and the only one where the post-create inventory (or its
 * absence) decides whether the paste has a PTY to bind to.
 *
 * Evidence: one screen recording of the delivery interaction, one screenshot after the host's stub
 * agent reported the submission, and the stub's own report (argv, cwd, one submitted message).
 */

const STUB_SCRIPT = path.join(
  process.cwd(),
  'tests',
  'e2e',
  'fixtures',
  'golden-stub-agent',
  'golden-stub-agent.js'
)
const WRAPPER_ARG = '--paired-delivery-wrapper'
const evidenceDir =
  process.env.ORCA_E2E_EVIDENCE_DIR ?? path.join(os.tmpdir(), 'orca-e2e-88-paired-delivery')

type StubReport = {
  argv: string[]
  cwd: string
  submissions: { text: string; at: string }[]
}

function installStubAgentPath(): () => void {
  const launchEnv = getGoldenStubAgentLaunchEnv()
  const key = Object.keys(launchEnv)[0]!
  const previous = process.env[key]
  process.env[key] = launchEnv[key]
  return () => {
    if (previous === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = previous
    }
  }
}

function readStubReports(reportDir: string): { path: string; report: StubReport }[] {
  return readdirSync(reportDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const reportPath = path.join(reportDir, name)
      return { path: reportPath, report: JSON.parse(readFileSync(reportPath, 'utf8')) as StubReport }
    })
}

/**
 * Why a paint pulse: the CDP screencast emits a frame only when the compositor paints, and this
 * headless Electron window stops painting while it waits on the host PTY — the first recording was
 * a 3 s clip of the confirm panel that ended before the delivery. A tiny animating dot keeps the
 * compositor producing frames, so the screencast covers the whole interaction. It is removed before
 * the final screenshot and does not take pointer events.
 */
async function installPaintPulse(page: Page): Promise<void> {
  await page.evaluate(() => {
    const dot = document.createElement('div')
    dot.id = 'e2e-paint-pulse'
    dot.style.cssText =
      'position:fixed;right:8px;bottom:8px;width:10px;height:10px;border-radius:9999px;' +
      'background:#e11d48;z-index:2147483647;pointer-events:none;'
    document.body.append(dot)
    const startedAt = performance.now()
    const tick = (): void => {
      const elapsed = performance.now() - startedAt
      dot.style.opacity = String(0.25 + 0.75 * Math.abs(Math.sin(elapsed / 250)))
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

async function removePaintPulse(page: Page): Promise<void> {
  await page.evaluate(() => document.getElementById('e2e-paint-pulse')?.remove()).catch(() => undefined)
}

async function waitForPairedWorktree(page: Page, worktreeId: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate((id) => {
          const store = window.__store
          if (!store) {
            return false
          }
          return Object.values(store.getState().worktreesByRepo)
            .flat()
            .some((worktree) => (worktree as { id: string }).id === id)
        }, worktreeId),
      { timeout: 90_000, message: `the paired client never mirrored worktree ${worktreeId}` }
    )
    .toBe(true)
}

async function preparePairedClient(
  page: Page,
  environmentId: string,
  wrapperPath: string,
  worktreeId: string
): Promise<void> {
  await page.evaluate(
    async ({ environmentId, wrapper, arg, worktreeId }) => {
      const store = window.__store
      if (!store) {
        throw new Error('window.__store is not available')
      }
      await store.getState().updateSettings({
        defaultTuiAgent: 'claude',
        agentCmdOverrides: { claude: wrapper },
        agentDefaultArgs: { claude: arg }
      })
      // Why: detection is not what #88 is about. The incident client already had the agent; pin the
      // same facts so a slow remote probe cannot turn this spec into a no-agent assertion.
      store.setState((state) => ({
        detectedAgentIds: ['claude'],
        remoteDetectedAgentIds: { ...state.remoteDetectedAgentIds, [environmentId]: ['claude'] }
      }))
      store.getState().setActiveView('terminal')
      store.getState().setActiveWorktree(worktreeId)
    },
    { environmentId, wrapper: wrapperPath, arg: WRAPPER_ARG, worktreeId }
  )
}

async function watchToasts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const target = window as unknown as { __e2eToastTexts: string[] }
    target.__e2eToastTexts = []
    const seen = new WeakSet<Element>()
    const scan = (): void => {
      for (const element of document.querySelectorAll('[data-sonner-toast]')) {
        if (seen.has(element)) {
          continue
        }
        seen.add(element)
        target.__e2eToastTexts.push((element.textContent ?? '').trim())
      }
    }
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true })
    scan()
  })
}

async function readToastTexts(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      (window as unknown as { __e2eToastTexts?: string[] }).__e2eToastTexts ?? []
  )
}

async function launchDeliveryFromSidebar(page: Page, worktreeId: string): Promise<void> {
  await worktreeRowSurface(page, worktreeId).click({ button: 'right', force: true })
  const deliver = page.getByTestId('worktree-context-menu-deliver')
  await expect(deliver).toBeVisible({ timeout: 15_000 })
  await deliver.click()
  await expect(page.getByTestId('task-workbench-deliver-confirm')).toBeVisible({ timeout: 15_000 })
  const targetBranch = page.getByTestId('task-workbench-deliver-target-branch')
  if ((await targetBranch.inputValue()).trim() === '') {
    await targetBranch.fill('master')
  }
  await page.getByTestId('task-workbench-deliver-submit').click()
}

test('paired-host delivery pastes the instruction into the agent the host created', async ({
  testRepoPath
}, testInfo: TestInfo) => {
  test.setTimeout(420_000)
  mkdirSync(evidenceDir, { recursive: true })
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-paired-deliver-'))
  const reportDir = path.join(fixtureRoot, 'reports')
  const wrapperLog = path.join(fixtureRoot, 'wrapper.log')
  const wrapperPath = path.join(fixtureRoot, 'agent-wrapper.sh')
  mkdirSync(reportDir, { recursive: true })
  writeFileSync(
    wrapperPath,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${wrapperLog}"\nexec "${process.execPath}" "${STUB_SCRIPT}" "$@"\n`,
    'utf8'
  )
  chmodSync(wrapperPath, 0o755)

  const restorePath = installStubAgentPath()
  const previousReportDir = process.env.ORCA_E2E_STUB_REPORT_DIR
  const previousPasteReady = process.env.ORCA_E2E_STUB_PASTE_READY
  process.env.ORCA_E2E_STUB_REPORT_DIR = reportDir
  process.env.ORCA_E2E_STUB_PASTE_READY = '1'
  let host: HeadlessPairedRuntimeHost | null = null
  let client: PairedElectronClient | null = null
  try {
    host = await launchHeadlessPairedRuntimeHost()
    const added = await host.client.call<{ repo: { id: string } }>('repo.add', {
      path: testRepoPath,
      kind: 'git'
    })
    // Why create the linked worktree over RPC: the host scan after `repo.add` is not the subject,
    // and a pre-existing on-disk worktree may not be in the row list yet. `noParent` keeps the
    // primary checkout untouched, which is what the delivery instruction promises.
    const created = await host.client.call<RuntimeWorktreeCreateResult>('worktree.create', {
      repo: `id:${added.result.repo.id}`,
      name: 'issue-88-paired-delivery',
      noParent: true,
      setupDecision: 'skip',
      activate: false
    })
    const linked = { id: created.result.worktree.id, path: created.result.worktree.path }
    client = await launchPairedElectronClient(host.offer, testInfo, 'issue-88-paired-client')
    await waitForSessionReady(client.page)
    await waitForPairedWorktree(client.page, linked.id)
    await preparePairedClient(client.page, client.environmentId, wrapperPath, linked.id)
    await ensureTerminalVisible(client.page)
    await watchToasts(client.page)

    await installPaintPulse(client.page)
    const recordingHandle = await startRecording(client.page, {
      outDir: path.join(evidenceDir, 'recording'),
      scope: 'caller-scoped',
      pace: 'paint'
    })
    try {
      await launchDeliveryFromSidebar(client.page, linked.id)

      const deliveryReports = (): { path: string; report: StubReport }[] =>
        readStubReports(reportDir).filter(
          (entry) =>
            entry.report.cwd === linked.path &&
            entry.report.argv.join(' ') === WRAPPER_ARG
        )

      await expect
        .poll(() => deliveryReports().length, {
          timeout: 150_000,
          message: 'the paired host never started the prepared wrapper in the delivered workspace'
        })
        .toBe(1)
      // The launch paste budget is 30s, so 40s is long enough for the failure toast the incident
      // reported to be on screen. On the fixed path the submission arrives well before it; the
      // recording is stopped on whichever branch we leave by.
      try {
        await expect
          .poll(() => deliveryReports()[0]?.report.submissions.length ?? 0, {
            timeout: 40_000,
            message: 'the paired host agent never received the delivery instruction'
          })
          .toBe(1)
      } catch (error) {
        await client.page.screenshot({
          path: path.join(evidenceDir, 'paired-delivery-timeout.png'),
          fullPage: false
        })
        await testInfo.attach('issue-88-toasts-timeout.json', {
          body: JSON.stringify(await readToastTexts(client.page), null, 2),
          contentType: 'application/json'
        })
        throw error
      }

      const delivery = deliveryReports()[0]!
      const instruction = delivery.report.submissions[0]!.text
      expect(instruction).toContain('Run the worktree-delivery flow for this workspace.')
      expect(instruction).toContain(`Workspace: ${linked.id}`)
      expect(instruction).toContain('swarm/skills/worktree-delivery/SKILL.md')
      expect(instruction).not.toBe(WRAPPER_ARG)
      // One wrapper invocation with its argument, and one bracketed paste with one Enter.
      expect(
        readFileSync(wrapperLog, 'utf8').trim().split(/\r?\n/).filter((line) => line === WRAPPER_ARG)
      ).toHaveLength(1)
      expect(delivery.report.argv).toEqual([WRAPPER_ARG])
      const rawInput = readFileSync(`${delivery.path}.stdin`, 'utf8')
      expect(rawInput.split('\x1b[200~')).toHaveLength(2)
      expect(rawInput.split('\x1b[201~')).toHaveLength(2)

      // The incident's lie: the host had a live session, but the client said no terminal existed.
      expect(await readToastTexts(client.page)).not.toEqual(
        expect.arrayContaining([expect.stringContaining('No terminal became available')])
      )
      expect(await readToastTexts(client.page)).not.toEqual(
        expect.arrayContaining([expect.stringContaining('could not deliver the instruction')])
      )

      // §7.12 S5: the marker lands on the mirrored parent row, so a second click reveals this
      // session instead of starting a second agent. Same host-surface-id normalization as the paste.
      const markerTabs = await client.page.evaluate((worktreeId) => {
        const tabs = window.__store?.getState().unifiedTabsByWorktree[worktreeId] ?? []
        return tabs.filter((tab) =>
          ((tab as { quickCommandLabel?: string | null }).quickCommandLabel ?? '').startsWith(
            'DELIVER'
          )
        ).length
      }, linked.id)
      expect(markerTabs).toBe(1)

      await ensureTerminalVisible(client.page)
      await client.page.screenshot({
        path: path.join(evidenceDir, 'paired-delivery-submitted.png'),
        fullPage: false
      })
      await testInfo.attach('issue-88-stub-report.json', {
        body: JSON.stringify(delivery.report, null, 2),
        contentType: 'application/json'
      })
      await testInfo.attach('issue-88-toasts.json', {
        body: JSON.stringify(await readToastTexts(client.page), null, 2),
        contentType: 'application/json'
      })
      console.log(`[issue-88] evidence: ${evidenceDir}`)
    } finally {
      await removePaintPulse(client.page)
      const artifact: RecordingArtifact | null = await recordingHandle.stop().catch(() => null)
      if (artifact?.videoPath) {
        const videoPath = path.join(evidenceDir, 'paired-delivery.mp4')
        copyFileSync(artifact.videoPath, videoPath)
        console.log(
          `[issue-88] video ${artifact.videoDurationSec ?? '?'}s / ${artifact.videoFrameCount ?? '?'} frames / ${artifact.capturedFrameCount} captured / largest gap ${artifact.largestGapSec.toFixed(2)}s`
        )
        await testInfo.attach('issue-88-paired-delivery.mp4', {
          path: videoPath,
          contentType: 'video/mp4'
        })
      } else {
        console.log(`[issue-88] recording produced no mp4; frames at ${recordingHandle.framesDir}`)
      }
    }
  } finally {
    await client?.dispose().catch(() => undefined)
    await host?.dispose().catch(() => undefined)
    restorePath()
    if (previousReportDir === undefined) {
      delete process.env.ORCA_E2E_STUB_REPORT_DIR
    } else {
      process.env.ORCA_E2E_STUB_REPORT_DIR = previousReportDir
    }
    if (previousPasteReady === undefined) {
      delete process.env.ORCA_E2E_STUB_PASTE_READY
    } else {
      process.env.ORCA_E2E_STUB_PASTE_READY = previousPasteReady
    }
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})
