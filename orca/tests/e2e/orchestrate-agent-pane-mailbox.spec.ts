/**
 * #237 Direction D end-to-end: `terminal.create --orchestrate` against a real
 * headless `orca serve` host must bind the new agent pane to an `auto_pane`
 * Run, route pane-addressed mail into that Run's mailbox, and push-nudge the
 * agent once it reports idle — all observable through the paired web client,
 * whose screenshot is the UI evidence.
 *
 * The agent is the mail-pane stand-in launched via `command` + `launchAgent`:
 * `startupAgent` would resolve the real codex binary and its structured
 * session machinery, which a fake cannot satisfy. Titles are driven through
 * the agent's control file; only a mounted terminal surface subscribes the PTY
 * stream that feeds the runtime's OSC title tracker, so the spec opens the
 * mirrored tab before driving the working→idle frames.
 */
import { expect, test } from './helpers/orca-app'
import { launchHeadlessPairedRuntimeHost } from './helpers/headless-paired-runtime-host'
import { launchPairedWebClient, type PairedWebClient } from './helpers/paired-electron-client'
import { openPairedClientTab } from './helpers/paired-host-terminal'
import { toWebTerminalSurfaceTabId } from '../../src/shared/terminal-surface-id'
import { RuntimeClient } from '../../src/cli/runtime-client'
import {
  CODEX_IDLE_TITLE,
  CODEX_WORKING_TITLE,
  createMailPaneAgent
} from './helpers/orchestration-mail-pane-agent'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const POINTER_NEEDLE = 'orchestration check'

test('orchestrate binds an agent pane to an auto_pane Run with a live mail push', async ({
  testRepoPath
}, testInfo) => {
  test.setTimeout(300_000)

  // `command` + `launchAgent` runs the mail-pane agent verbatim in the pane
  // while still claiming the codex identity the title detector expects —
  // `startupAgent` would instead resolve the real codex binary and spawn the
  // structured agent-session machinery, neither of which a fake can satisfy.
  const agent = createMailPaneAgent()

  const host = await launchHeadlessPairedRuntimeHost()
  // Why a wider timeout than host.client's 5s: the first call also opens the
  // orchestration DB, which runs the v46 migration on this fresh profile.
  const client = new RuntimeClient(host.userDataDir, 30_000, null, null)
  let webClient: PairedWebClient | null = null
  try {
    webClient = await launchPairedWebClient(host.app, host.offer, { waitForWorkspace: false })

    const added = await client.call<{ repo: { id: string } }>('repo.add', {
      path: testRepoPath,
      kind: 'git'
    })
    let worktreeId = ''
    await expect
      .poll(
        async () => {
          const listed = await client.call<{ worktrees: { id: string }[] }>('worktree.list', {
            repo: `id:${added.result.repo.id}`
          })
          worktreeId = listed.result.worktrees[0]?.id ?? ''
          return worktreeId
        },
        { timeout: 60_000, message: 'runtime never listed the repo worktree' }
      )
      .not.toBe('')
    await expect
      .poll(
        () =>
          webClient?.page.evaluate(
            (id) =>
              (window.__store?.getState().allWorktrees() ?? []).some(
                (worktree) => worktree.id === id
              ),
            worktreeId
          ) ?? false,
        { timeout: 60_000, message: 'paired client never mirrored the host worktree' }
      )
      .toBe(true)
    await webClient.page.locator('[data-worktree-sidebar]').waitFor({
      state: 'visible',
      timeout: 30_000
    })
    const created = await client.call<{
      terminal: {
        handle: string
        tabId?: string
        orchestrationRunId?: string
        paneKey?: string | null
      }
    }>('terminal.create', {
      worktree: `id:${worktreeId}`,
      command: agent.launchCommand,
      launchAgent: 'codex',
      orchestrate: true,
      clientMutationId: randomUUID()
    })
    const terminal = created.result.terminal
    const handle = terminal.handle
    const runId = terminal.orchestrationRunId
    expect(handle).toMatch(/^term_/)
    expect(runId).toMatch(/^run_/)
    expect(terminal.tabId).toBeTruthy()

    // Mount the mirrored terminal surface: only a subscribed pane streams PTY
    // output into the runtime's OSC title tracker, which the push gate reads.
    await openPairedClientTab(
      webClient.page,
      worktreeId,
      toWebTerminalSurfaceTabId(terminal.tabId!)
    )

    await expect
      .poll(() => agent.hasStarted(), {
        timeout: 60_000,
        message: 'fake codex never started in the pane'
      })
      .toBe(true)

    const shown = await client.call<{ run: { id: string; kind?: string } }>(
      'orchestration.runShow',
      { id: runId }
    )
    expect(shown.result.run).toMatchObject({ id: runId, kind: 'auto_pane' })

    // Mail addressed to the pane resolves its bound Run — no run_unbound, no
    // enqueue_only warning.
    const sent = await client.call<{
      message: { id: string; run_id: string }
      delivery?: string
    }>('orchestration.send', {
      from: 'e2e-sender',
      to: handle,
      subject: 'orchestrate e2e',
      body: 'first'
    })
    expect(sent.result.message.run_id).toBe(runId)
    expect(sent.result.delivery).not.toBe('enqueue_only')

    // Put the fake agent through a live working→idle transition so the push
    // gate sees settled evidence, then send the mail that must be nudged.
    agent.setTitle(CODEX_WORKING_TITLE)
    await expect
      .poll(
        async () => {
          const listed = await client.call<{
            terminals: { handle: string; title: string | null }[]
          }>('terminal.list')
          return listed.result.terminals.find((entry) => entry.handle === handle)?.title ?? null
        },
        { timeout: 30_000, message: 'runtime never observed the working title' }
      )
      .toBe(CODEX_WORKING_TITLE)
    agent.setTitle(CODEX_IDLE_TITLE)
    await expect
      .poll(
        async () => {
          const listed = await client.call<{
            terminals: { handle: string; title: string | null }[]
          }>('terminal.list')
          return listed.result.terminals.find((entry) => entry.handle === handle)?.title ?? null
        },
        { timeout: 30_000, message: 'runtime never observed the idle title' }
      )
      .toBe(CODEX_IDLE_TITLE)

    await client.call('orchestration.send', {
      from: 'e2e-sender',
      to: handle,
      subject: 'orchestrate e2e',
      body: 'nudge me'
    })
    await expect
      .poll(() => agent.readStdin().includes(POINTER_NEEDLE), {
        timeout: 30_000,
        message: 'pointer never reached the agent pane stdin'
      })
      .toBe(true)

    const screenshot = await webClient.page.screenshot({ fullPage: true })
    mkdirSync(testInfo.outputDir, { recursive: true })
    writeFileSync(path.join(testInfo.outputDir, 'orchestrate-pane-ui.png'), screenshot)
    await testInfo.attach('orchestrate-pane-ui', {
      body: screenshot,
      contentType: 'image/png'
    })

    // Phase 2: an explicit pane close retires the still-unpromoted auto_pane
    // Run — the row stays auditable via runShow but leaves run-list, refuses
    // run: sends, and drops out of the pane-address fallback.
    await client.call('terminal.close', { terminal: handle })
    await expect
      .poll(
        async () => {
          const shown = await client.call<{ run: { retired_at: string | null } }>(
            'orchestration.runShow',
            { id: runId }
          )
          return shown.result.run.retired_at
        },
        { timeout: 15_000, message: 'run was not retired after the pane closed' }
      )
      .not.toBeNull()

    const listed = await client.call<{ runs: { id: string }[] }>('orchestration.runList', {})
    expect(listed.result.runs.map((run) => run.id)).not.toContain(runId)
    await expect(
      client.call('orchestration.send', {
        from: 'e2e-sender',
        to: `run:${runId}`,
        subject: 'after close'
      })
    ).rejects.toThrow(/retired/)
  } finally {
    await webClient?.dispose()
    await host.dispose()
  }
})
