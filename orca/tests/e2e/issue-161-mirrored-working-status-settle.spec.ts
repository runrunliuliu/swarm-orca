/**
 * Issue #161: a paired web client's mirrored terminal pane must not stay
 * `Working` forever after the host-side turn ends.
 *
 * Topology: headed Orca host + paired web client (second window of the same
 * Electron app, loaded through the runtime pairing URL). A terminal created
 * through the client's web-runtime bridge runs on the host and mirrors back.
 *
 * Repro shape, matching the issue evidence:
 *   - the pane's byte stream carries OSC 9999 `working` agent-status frames and
 *     then goes completely silent (no idle title, no more bytes);
 *   - the host learns the turn ended through its hook channel (`agent_end`,
 *     the same row the issue's host-side audit found);
 *   - before the fix the client's own byte-derived `working` row fenced the
 *     host's `done` out indefinitely (cross-machine `updatedAt` comparison),
 *     so the mirrored tab's activity dot stayed `Working`;
 *   - after the fix the host `done` settles once the receiver's OSC quiet
 *     window (STALE_WORKING_TITLE_TIMEOUT_MS = 3s) has elapsed.
 *
 * Assertions:
 *   - client `agentStatusByPaneKey[mirroredPaneKey].state` reaches `done`;
 *   - the mirrored sortable tab's `data-agent-activity-status` leaves
 *     `working` and does not flap back while observed;
 *   - the status stays `done` (no return to `working`) for a settle window.
 *
 * Run:
 *   pnpm exec playwright test tests/e2e/issue-161-mirrored-working-status-settle.spec.ts \
 *     --config tests/playwright.config.ts --project electron-headless --workers=1
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'
import {
  createRuntimeDesktopPairingOffer,
  launchPairedWebClient
} from './helpers/paired-electron-client'
import { readHookEndpoint } from './helpers/agent-hook-endpoint'
import type { AgentHookEndpoint } from '../../src/shared/agent-hook-endpoint-file'
import { startScenarioEvidence } from './helpers/evidence-capture'
import { makePaneKey } from '../../src/shared/stable-pane-id'
import { toWebTerminalSurfaceTabId } from '../../src/shared/terminal-surface-id'
import type { RuntimeTerminalSummary } from '../../src/shared/runtime-types'

// Why overridable: the pre-fix baseline run publishes the same scenario as a
// 'failed' package under a sibling slug instead of overwriting the passing one.
const SLUG =
  process.env.ORCA_E2E_EVIDENCE_SLUG ?? 'issue-161-mirrored-working-status-settle'
const COMMAND =
  'SKIP_BUILD=1 ORCA_CAPTURE_EVIDENCE=1 pnpm exec playwright test ' +
  'tests/e2e/issue-161-mirrored-working-status-settle.spec.ts ' +
  '--config tests/playwright.config.ts --project electron-headless --workers=1'

const scratch = mkdtempSync(path.join(os.tmpdir(), 'orca-issue-161-'))
const stopMarkerPath = path.join(scratch, 'agent-stop')
const fixtureScriptPath = path.join(scratch, 'osc9999-working-then-silent.mjs')

// Emits OSC 9999 {"state":"working"} every 100ms until the stop marker exists,
// then falls silent forever while keeping the PTY alive — the exact "hook says
// done, bytes say nothing new" shape from the issue.
writeFileSync(
  fixtureScriptPath,
  [
    "import { existsSync } from 'node:fs'",
    `const stopMarker = ${JSON.stringify(stopMarkerPath)}`,
    'const payload = JSON.stringify({ state: \'working\', agentType: \'pi\', prompt: \'issue-161 repro\' })',
    'const timer = setInterval(() => {',
    '  if (existsSync(stopMarker)) {',
    '    clearInterval(timer)',
    '    return',
    '  }',
    '  process.stdout.write(\'\\x1b]9999;\' + payload + \'\\x07\')',
    '}, 100)',
    'process.stdin.resume()'
  ].join('\n')
)

test.afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

async function callClient<TResult>(page: Page, method: string, params: unknown): Promise<TResult> {
  return page.evaluate(
    async ({ method, params }) => {
      const response = await window.api.runtime.call({ method, params })
      if (!response.ok) {
        throw new Error(`${response.error.code}: ${response.error.message}`)
      }
      return response.result
    },
    { method, params }
  ) as Promise<TResult>
}

async function listTerminals(page: Page, worktreeId: string): Promise<RuntimeTerminalSummary[]> {
  return (
    await callClient<{ terminals: RuntimeTerminalSummary[] }>(page, 'terminal.list', {
      worktree: `id:${worktreeId}`
    })
  ).terminals
}

async function readClientAgentState(page: Page, paneKey: string): Promise<string | null> {
  return page.evaluate((key) => {
    const state = window.__store?.getState()
    return state?.agentStatusByPaneKey[key]?.state ?? null
  }, paneKey)
}

async function readTabActivityStatus(page: Page, tabId: string): Promise<string | null> {
  return page.evaluate((id) => {
    return (
      document
        .querySelector(`[data-testid="sortable-tab"][data-tab-id="${id}"]`)
        ?.getAttribute('data-agent-activity-status') ?? null
    )
  }, tabId)
}

async function emitPiAgentEnd(
  endpoint: AgentHookEndpoint,
  args: { paneKey: string; worktreeId: string }
): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${endpoint.port}/hook/pi`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Orca-Agent-Hook-Token': endpoint.token
    },
    body: JSON.stringify({
      paneKey: args.paneKey,
      tabId: args.paneKey.split(':')[0],
      worktreeId: args.worktreeId,
      env: endpoint.env,
      version: endpoint.version,
      payload: { hook_event_name: 'agent_end' }
    })
  })
  expect(response.status).toBe(204)
}

function notCaptured(recordingEnabled: boolean): string[] {
  const gaps: string[] = []
  if (!recordingEnabled) {
    gaps.push(
      'No clip: this run set ORCA_CAPTURE_EVIDENCE but not ORCA_E2E_EVIDENCE_RECORDING, so only stills were captured — an unobserved span, not a recording failure.'
    )
  }
  return gaps
}

test('mirrored web tab settles off Working after host agent_end with silent PTY', async ({
  electronApp,
  orcaPage
}) => {
  test.setTimeout(240_000)

  const offer = await createRuntimeDesktopPairingOffer(orcaPage)
  const client = await launchPairedWebClient(electronApp, offer)
  const evidence = await startScenarioEvidence({
    page: client.page,
    electronApp,
    slug: SLUG
  })
  try {
    const worktreeId = await orcaPage.evaluate(() => {
      const state = window.__store?.getState()
      if (!state?.activeWorktreeId) {
        throw new Error('Headed host did not select its seeded worktree')
      }
      return state.activeWorktreeId
    })
    await expect
      .poll(
        () =>
          client.page.evaluate(
            (id) =>
              window.__store
                ?.getState()
                .allWorktrees()
                .some((worktree) => worktree.id === id),
            worktreeId
          ),
        { timeout: 30_000 }
      )
      .toBe(true)
    const session = await client.page.evaluate(async (selectedWorktreeId) => {
      const environment = (await window.api.runtimeEnvironments.list())[0]
      if (!environment) {
        throw new Error('Paired client did not retain its runtime environment')
      }
      return { worktreeId: selectedWorktreeId, environmentId: environment.id }
    }, worktreeId)
    await client.page.evaluate((id) => window.__store?.getState().setActiveWorktree(id), worktreeId)

    const beforeHandles = new Set(
      (await listTerminals(client.page, session.worktreeId)).map((t) => t.handle)
    )

    // Create the repro terminal through the client's web-runtime bridge so the
    // host owns the PTY and the client owns a mirrored surface for it.
    const command = [process.execPath, fixtureScriptPath].map(shellQuote).join(' ')
    const outcome = await client.page.evaluate(
      async ({ args, command }) => {
        const bridge = (
          window as unknown as {
            __webRuntimeSessionE2E?: {
              createTerminal: (
                launch: Record<string, unknown>
              ) => Promise<{ status: string; message?: string }>
            }
          }
        ).__webRuntimeSessionE2E
        if (!bridge) {
          throw new Error('Web runtime session E2E bridge is unavailable')
        }
        return bridge.createTerminal({ ...args, command })
      },
      {
        args: {
          worktreeId: session.worktreeId,
          environmentId: session.environmentId,
          activate: true
        },
        command
      }
    )
    expect(outcome).toEqual({ status: 'created' })

    let terminal: RuntimeTerminalSummary | undefined
    await expect
      .poll(
        async () => {
          const terminals = await listTerminals(client.page, session.worktreeId)
          const created = terminals.filter((t) => !beforeHandles.has(t.handle))
          terminal = created[0]
          return created.length
        },
        { timeout: 20_000 }
      )
      .toBe(1)
    if (!terminal) {
      throw new Error('Created terminal was not published')
    }

    const mirrorTabId = toWebTerminalSurfaceTabId(terminal.tabId)
    const mirrorPaneKey = makePaneKey(mirrorTabId, terminal.leafId)
    const hostPaneKey = makePaneKey(terminal.tabId, terminal.leafId)

    // The client's byte pipeline must claim the pane as renderer-owned working
    // before the host's done can be contested — this is the fence the fix
    // relaxes after the OSC quiet window.
    await expect
      .poll(() => readClientAgentState(client.page, mirrorPaneKey), { timeout: 45_000 })
      .toBe('working')
    await expect
      .poll(() => readTabActivityStatus(client.page, mirrorTabId), { timeout: 15_000 })
      .toBe('working')
    await evidence.capture(
      '01-scenario-mirrored-tab-working.png',
      'Contested state: the mirrored web tab shows Working from the client\'s own byte-derived OSC 9999 row while the PTY has already gone silent.'
    )

    // Turn ends host-side only: bytes go silent, hook publishes done.
    writeFileSync(stopMarkerPath, 'stop\n')
    const endpoint = await readHookEndpoint(electronApp)
    await emitPiAgentEnd(endpoint, { paneKey: hostPaneKey, worktreeId: session.worktreeId })

    // Sanity: the host row itself reached done before blaming the mirror.
    await expect
      .poll(
        () =>
          orcaPage.evaluate((key) => {
            const state = window.__store?.getState()
            return state?.agentStatusByPaneKey[key]?.state ?? null
          }, hostPaneKey),
        { timeout: 15_000 }
      )
      .toBe('done')

    // The contested settle: host done must win once the client's OSC stream
    // has been quiet for the receiver-side window (3s) plus snapshot latency.
    // Bounded probe so a pre-fix build can still publish its stuck-state
    // evidence instead of dying inside expect.poll.
    const settleDeadline = Date.now() + 30_000
    let clientState: string | null = null
    while (Date.now() < settleDeadline) {
      clientState = await readClientAgentState(client.page, mirrorPaneKey)
      if (clientState === 'done') {
        break
      }
      await client.page.waitForTimeout(500)
    }
    if (clientState !== 'done') {
      await evidence.capture(
        '02-scenario-mirrored-tab-still-working.png',
        'Pre-fix baseline: 30s after host agent_end the mirrored tab is still Working — the client-owned OSC row fenced the host done out.'
      )
      await evidence.finish({
        slug: SLUG,
        issue: 161,
        command: COMMAND,
        notCaptured: notCaptured(evidence.recordingEnabled),
        result: 'failed',
        note: 'Run against the pre-fix baseline: the mirrored pane stayed working >30s after host agent_end with a silent PTY; this is the issue #161 reproduction, not a pass.'
      })
      expect(clientState, 'mirrored pane did not settle to done').toBe('done')
    }

    await expect
      .poll(() => readTabActivityStatus(client.page, mirrorTabId), { timeout: 15_000 })
      .not.toBe('working')
    await evidence.capture(
      '02-scenario-mirrored-tab-settled.png',
      'After the fix: the same mirrored tab leaves Working once the OSC quiet window elapses; the host done row wins the contested pane.'
    )

    // No flap back: a later host republication or stale local row must not
    // resurrect Working while the PTY stays silent.
    await client.page.waitForTimeout(6_000)
    expect(await readClientAgentState(client.page, mirrorPaneKey)).toBe('done')
    expect(await readTabActivityStatus(client.page, mirrorTabId)).not.toBe('working')

    await evidence.finish({
      slug: SLUG,
      issue: 161,
      command: COMMAND,
      notCaptured: notCaptured(evidence.recordingEnabled),
      note: 'Fixture is a scripted PTY emitting OSC 9999 working frames then silence; host done arrives via the pi agent_end hook. No real agent CLI ran.'
    })
  } catch (error) {
    await evidence.abort()
    throw error
  } finally {
    await client.dispose()
  }
})
