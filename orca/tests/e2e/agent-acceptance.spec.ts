import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { Page } from '@stablyai/playwright-test'
import { RuntimeClient } from '../../src/cli/runtime-client'
import type {
  DispatchContextRow,
  MessageRow,
  TaskRow
} from '../../src/main/runtime/orchestration/types'
import type { RuntimeTerminalListResult } from '../../src/shared/runtime-types'
import { test, expect } from './helpers/orca-app'
import { buildFakeAgentCommandOverride } from './helpers/fake-agent-command-override'
import { captureEvidence } from './helpers/evidence-capture'
import { expectTerminalAccessibilityText } from './helpers/terminal-accessibility-tree'
import { ensureTerminalVisible, waitForSessionReady } from './helpers/store'
import { waitForActivePaneHookDescriptor, waitForActivePanePtyId } from './helpers/terminal'
import {
  publishAcceptanceAttempt,
  type AcceptanceCheckpoint
} from './helpers/agent-acceptance-report'
import {
  git,
  hashFile,
  readBuildIdentity,
  readDirty,
  sha256
} from './helpers/sim-remote/evidence-package-provenance'

const contract = {
  version: 1,
  issue: 62,
  mode: 'scripted',
  project: 'electron-headless',
  viewport: { width: 1280, height: 800 },
  workerCount: 2,
  workerStartTimeoutMs: 15_000,
  attemptTimeoutMs: 120_000,
  retries: 0
} as const

const scenarios = [
  {
    id: 'S1',
    betaOutcome: 'succeeded',
    betaResult: 'sum 9',
    summary: 'E2E summary: alpha 5 + beta 9 = 14'
  },
  {
    id: 'S3',
    betaOutcome: 'failed',
    betaResult: 'input rejected',
    summary: 'E2E blocked: beta input rejected'
  }
] as const
const spec = 'tests/e2e/agent-acceptance.spec.ts'
const workerSource = 'tests/e2e/fixtures/agent-acceptance/worker.cjs'

type WorkerEvent = {
  terminal: string
  task: string
  dispatch: string
  pid: number
  startedAt: number
  event: 'working' | 'reported'
  finishedAt?: number
  exitCode?: number
}

function tab(page: Page, id: string) {
  return page.locator(`[data-testid="sortable-tab"][data-tab-id=${JSON.stringify(id)}]`)
}

async function sourcePin(scenario: (typeof scenarios)[number]) {
  const cwd = process.cwd()
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim()
  const repoSha = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
  const specSha = (await hashFile(spec)).sha256
  const dirty = await readDirty(root, specSha, [])
  return {
    repoSha,
    specSha,
    scenarioSha: sha256(JSON.stringify({ contract, scenario })),
    fixtureSha: (await hashFile(workerSource)).sha256,
    dirty: { patch: dirty.patch.sha256, untracked: dirty.untracked },
    build: await readBuildIdentity(cwd, repoSha, specSha)
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false
    }
    throw error
  }
}

// oxlint-disable-next-line no-empty-pattern -- Playwright hook signatures require fixture destructuring.
test.beforeEach(({}, info) => {
  test.skip(
    info.project.metadata.agentAcceptance !== true || process.env.ORCA_CAPTURE_EVIDENCE !== '1',
    'Use the opt-in Agent acceptance project'
  )
  test.skip(process.platform === 'win32', 'The pilot uses a POSIX Worker executable')
})

for (const scenario of scenarios) {
  test(`${scenario.id} scripted Worker acceptance`, async ({
    orcaPage: page,
    electronApp,
    registerPostElectronShutdownCleanup,
    seededRepoPath
  }, info) => {
    test.setTimeout(contract.attemptTimeoutMs)
    expect(info.project.retries).toBe(contract.retries)

    const prefix = `agent-acceptance-${scenario.id.toLowerCase()}-`
    const slug = process.env.ORCA_ACCEPTANCE_ATTEMPT ?? `${prefix}${randomUUID()}`
    if (
      !slug.startsWith(prefix) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(slug.slice(prefix.length)) ||
      existsSync(path.join('pr-evidence', slug))
    ) {
      throw new Error('Expected a new, scenario-matched acceptance attempt')
    }
    const fixture = info.outputPath('fixture')
    const executable = path.join(fixture, 'codex')
    const ledgerPath = path.join(fixture, 'worker-events.ndjson')
    const ledger = async (): Promise<WorkerEvent[]> =>
      existsSync(ledgerPath)
        ? (await readFile(ledgerPath, 'utf8'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : []
    const checkpoints: AcceptanceCheckpoint[] = []
    const facts: Record<string, unknown> = { scenario, attempt: slug, seededRepoPath, fixture }
    const profile = await electronApp.evaluate(({ app }) => app.getPath('userData'))
    const appPid = electronApp.process().pid
    facts.profile = profile
    facts.appPid = appPid
    const pin = await sourcePin(scenario)
    facts.pin = pin
    const client = new RuntimeClient(profile, 20_000, null, null)
    let failure: unknown
    let runId: string | undefined

    const capture = async (file: string, name: string, nativeRefs: string[]) => {
      const result = await captureEvidence({
        page,
        name: `${slug}-frames/${file}`,
        animations: 'disabled'
      })
      if (!result.screenshotPath) {
        throw new Error(result.skipped ?? 'Required screenshot is missing')
      }
      checkpoints.push({
        file,
        name,
        nativeRefs,
        at: Date.now(),
        sha256: (await hashFile(result.screenshotPath)).sha256
      })
    }
    registerPostElectronShutdownCleanup(async () => {
      const events = await ledger()
      facts.workerEvents = events
      const livePids = [...new Set(events.map(({ pid }) => pid))].filter(alive)
      facts.cleanup = {
        profilePresent: existsSync(profile),
        appAlive: appPid ? alive(appPid) : null,
        livePids
      }
      const blocked = existsSync(profile) || !appPid || alive(appPid) || livePids.length > 0
      if (!blocked) {
        await rm(fixture, { recursive: true, force: true })
      }
      await publishAcceptanceAttempt({
        scenario: scenario.id,
        slug,
        facts,
        checkpoints,
        traceDirectory: info.outputDir,
        command: `ORCA_BACKGROUND_LAUNCH=1 ORCA_CAPTURE_EVIDENCE=1 node_modules/.bin/playwright test ${spec} --config tests/agent-acceptance.config.ts --project electron-headless --grep '${scenario.id} scripted Worker acceptance$'`,
        status: failure || blocked ? 'failed' : 'passed',
        verdict: blocked ? 'BLOCKED' : failure ? 'FAIL' : 'PASS',
        problem: [
          failure instanceof Error ? failure.message : failure,
          blocked ? 'Owned resources remain or could not be verified' : ''
        ]
          .filter(Boolean)
          .join('\n')
      })
      if (blocked) {
        throw new Error('Acceptance cleanup could not verify release of owned resources')
      }
    })

    try {
      await mkdir(fixture, { recursive: true })
      // Node is supplied by the local test runner. The Worker uses its real pane identity.
      const source = await readFile(workerSource, 'utf8')
      const env = {
        ORCA_ACCEPTANCE_CLI: path.resolve('out/cli/index.js'),
        ORCA_ACCEPTANCE_FIXTURE: fixture,
        ORCA_USER_DATA_PATH: profile
      }
      const startup = Object.entries(env)
        .map(([key, value]) => `process.env[${JSON.stringify(key)}] = ${JSON.stringify(value)}`)
        .join('\n')
      await writeFile(executable, `#!/usr/bin/env node\n${startup}\n${source}`)
      await chmod(executable, 0o700)
      facts.executableSha = (await hashFile(executable)).sha256
      await page.setViewportSize(contract.viewport)
      await waitForSessionReady(page)
      await page.evaluate(async (command) => {
        await window.__store?.getState().updateSettings({ agentCmdOverrides: { codex: command } })
      }, buildFakeAgentCommandOverride(executable))
      await ensureTerminalVisible(page)
      await waitForActivePanePtyId(page)
      const pane = await waitForActivePaneHookDescriptor(page)
      const coordinator = (
        await client.call<{ terminal: { handle: string; tabId: string } }>('terminal.resolvePane', {
          paneKey: pane.paneKey
        })
      ).result.terminal
      const coordinatorTab = coordinator.tabId
      runId = (
        await client.call<{ run: { id: string } }>('orchestration.runCreate', {
          objective: `Synthetic acceptance ${scenario.id}`,
          from: coordinator.handle
        })
      ).result.run.id
      facts.runId = runId
      facts.coordinator = coordinator.handle
      await expect(tab(page, coordinatorTab)).toBeVisible()
      await capture('01-scenario-start.png', 'Coordinator terminal before dispatch', [
        runId,
        coordinator.handle
      ])

      const jobs = [
        { label: 'alpha', outcome: 'succeeded', result: 'sum 5' },
        { label: 'beta', outcome: scenario.betaOutcome, result: scenario.betaResult }
      ]
      const workers = []
      for (const job of jobs) {
        const { task } = (
          await client.call<{ task: TaskRow }>('orchestration.taskCreate', {
            spec: `E2E JOB ${job.label} ${job.outcome}`,
            run: runId,
            callerTerminalHandle: coordinator.handle
          })
        ).result
        const started = (
          await client.call<{
            state: string
            effects: { role?: string; kind: string; id?: string }[]
          }>('orchestration.workerStart', {
            task: task.id,
            from: coordinator.handle,
            agent: 'codex',
            timeoutMs: contract.workerStartTimeoutMs
          })
        ).result
        expect(started.state).toBe('ready')
        const handle = started.effects.find(
          ({ kind, role }) => kind === 'terminal' && role === 'agent'
        )?.id
        const terminals = (await client.call<RuntimeTerminalListResult>('terminal.list')).result
          .terminals
        const terminal = terminals.find((entry) => entry.handle === handle)
        const { dispatch } = (
          await client.call<{ dispatch: DispatchContextRow | null }>('orchestration.dispatchShow', {
            task: task.id
          })
        ).result
        if (!terminal?.tabId || !dispatch) {
          throw new Error('Worker did not return a terminal tab and Dispatch')
        }
        expect(dispatch).toMatchObject({
          run_id: runId,
          task_id: task.id,
          assignee_handle: terminal.handle,
          status: 'dispatched'
        })
        workers.push({
          ...job,
          task: task.id,
          dispatch: dispatch.id,
          handle: terminal.handle,
          tabId: terminal.tabId,
          incarnationId: terminal.incarnationId
        })
        facts.workers = workers
      }

      await expect.poll(async () => (await ledger()).length).toBe(2)
      const working = await ledger()
      expect(new Set(working.map(({ pid }) => pid)).size).toBe(2)
      for (const [index, worker] of workers.entries()) {
        const event = working.find(({ dispatch }) => dispatch === worker.dispatch)
        expect(event).toMatchObject({
          task: worker.task,
          terminal: worker.handle,
          event: 'working'
        })
        expect(event && alive(event.pid)).toBe(true)
        await tab(page, worker.tabId).click()
        await expect(tab(page, worker.tabId)).toHaveAttribute('data-active', 'true')
        await expectTerminalAccessibilityText(page, worker.tabId, `E2E working ${worker.label}`)
        await capture(
          `0${index + 2}-scenario-working-${worker.label}.png`,
          `Open ${worker.label} terminal`,
          [runId, worker.task, worker.dispatch, worker.handle]
        )
      }
      facts.viewport = page.viewportSize()
      facts.releasedAt = Date.now()
      await writeFile(path.join(fixture, 'release-results'), '')
      await expect.poll(async () => (await ledger()).length).toBe(4)
      const reported = (await ledger()).filter(({ event }) => event === 'reported')
      expect(reported.map(({ exitCode }) => exitCode)).toEqual([0, 0])
      expect(Math.max(...working.map(({ startedAt }) => startedAt))).toBeLessThan(
        Math.min(...reported.map(({ finishedAt }) => finishedAt ?? 0))
      )

      const { messages } = (
        await client.call<{ messages: MessageRow[] }>('orchestration.check', {
          run: runId,
          terminal: coordinator.handle,
          types: 'worker_done'
        })
      ).result
      facts.mail = messages
      expect(messages).toHaveLength(2)
      for (const [index, worker] of workers.entries()) {
        const message = messages.find(({ subject }) => subject === worker.label)
        expect(message).toMatchObject({
          run_id: runId,
          from_handle: worker.handle,
          body: worker.result,
          type: 'worker_done'
        })
        expect(JSON.parse(message?.payload ?? '{}')).toMatchObject({
          taskId: worker.task,
          dispatchId: worker.dispatch,
          outcome: worker.outcome
        })
        const { dispatch } = (
          await client.call<{ dispatch: DispatchContextRow }>('orchestration.dispatchShow', {
            task: worker.task
          })
        ).result
        expect(dispatch.status).toBe(worker.outcome === 'succeeded' ? 'completed' : 'failed')
        await tab(page, worker.tabId).click()
        await expectTerminalAccessibilityText(
          page,
          worker.tabId,
          `E2E ${worker.label} ${worker.outcome}: ${worker.result}`
        )
        await capture(
          `0${index + 4}-scenario-result-${worker.label}.png`,
          `Outcome rendered for ${worker.label}`,
          [runId, worker.task, worker.dispatch, worker.handle, message?.id ?? '']
        )
      }
      await tab(page, coordinatorTab).click()
      // Use octal escapes so the PTY echo cannot satisfy the rendered-output assertion.
      const octal = Array.from(
        Buffer.from(scenario.summary),
        (byte) => `\\${byte.toString(8)}`
      ).join('')
      await client.call('terminal.send', {
        terminal: coordinator.handle,
        text: `printf '${octal}\\n'`,
        enter: true
      })
      await expectTerminalAccessibilityText(page, coordinatorTab, scenario.summary)
      await capture('06-scenario-summary.png', 'Scripted Coordinator summary', [
        runId,
        ...messages.map(({ id }) => id)
      ])
      expect(checkpoints).toHaveLength(6)

      const releases = []
      for (const worker of workers) {
        const release = (
          await client.call<{ state: string; dispatchId: string }>('orchestration.workerRelease', {
            dispatch: worker.dispatch
          })
        ).result
        releases.push(release)
        facts.releases = releases
        expect(release).toMatchObject({ dispatchId: worker.dispatch, state: 'released' })
      }
      const inventory = (
        await client.call<{ tasks: TaskRow[] }>('orchestration.taskList', {
          run: runId,
          callerTerminalHandle: coordinator.handle
        })
      ).result.tasks
      facts.finalTasks = inventory.map(({ id, status }) => ({ id, status }))
      expect(inventory.map(({ id }) => id).sort()).toEqual(workers.map(({ task }) => task).sort())
      const history = (
        await client.call<{ messages: MessageRow[] }>('orchestration.check', {
          run: runId,
          terminal: coordinator.handle,
          types: 'worker_done',
          all: true
        })
      ).result.messages
      expect(history.map(({ id }) => id).sort()).toEqual(messages.map(({ id }) => id).sort())
      expect(await sourcePin(scenario)).toEqual(pin)
    } catch (error) {
      failure = error
      try {
        await capture('07-scenario-failure.png', 'State at failure', runId ? [runId] : [])
      } catch (captureError) {
        facts.failureCaptureError = String(captureError)
      }
      throw error
    }
  })
}
