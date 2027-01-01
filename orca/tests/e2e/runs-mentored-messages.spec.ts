import type { ElectronApplication, Page } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'
import { startScenarioEvidence } from './helpers/evidence-capture'
import { waitForSessionReady } from './helpers/store'
import {
  countCellsOverflowing,
  measuredBox,
  resizeWindowWidth
} from './helpers/runs-overview-layout'

/**
 * Issue #810 renderer fixture: a released mentored Run whose Board is OFF still has a real
 * mailbox. The app, preload, renderer, store and CSS are real; only the `runtime:call` replies
 * the Runs view reads are synthetic. No pair, terminal, model turn or delivery is exercised.
 */
const SLUG = 'issue-810-runs-mentored-messages'
const RUN_ID = 'run_mentor_e2e_810'
const WORKER = 'term_worker_e2e_810'
const MENTOR = 'term_mentor_e2e_810'
const COMMAND =
  'SKIP_BUILD=1 ORCA_CAPTURE_EVIDENCE=1 node node_modules/playwright/cli.js test ' +
  '--config tests/playwright.config.ts --project electron-headless --workers=1 ' +
  'tests/e2e/runs-mentored-messages.spec.ts'

function message(
  id: string,
  sequence: number,
  from: string,
  to: string,
  subject: string,
  body: string
) {
  return {
    id,
    run_id: RUN_ID,
    from_handle: from,
    to_handle: to,
    type: 'status',
    subject,
    body,
    created_at: `2026-01-02T21:${String(10 + sequence).padStart(2, '0')}:00Z`,
    sequence,
    thread_id: null
  }
}

const LONG_PAYLOAD = [
  'Files to touch:',
  '  orca/src/renderer/src/components/runs/RunMessagesPanel.tsx',
  '  orca/src/renderer/src/lib/run-mailbox-messages.ts',
  'Approach: parse only strict leading checkpoint/verdict headers, keep payloads collapsed by default.',
  'Test plan: parser unit tests plus this Electron fixture.',
  'Out of scope: backend board changes, delivery authority, terminal control.'
].join('\n')

const GIT_PAYLOAD = [
  'git status --porcelain',
  ' M orca/src/renderer/src/components/runs/RunDetailPane.tsx',
  ' M orca/src/renderer/src/components/runs/RunsPage.tsx',
  '?? orca/src/renderer/src/components/runs/RunMessagesPanel.tsx',
  'diff --stat: 11 files changed, 742 insertions(+), 38 deletions(-)',
  'vitest: 32 passed, 0 failed'
].join('\n')

function mailboxMessages(): unknown[] {
  return [
    message(
      'm1',
      1,
      WORKER,
      MENTOR,
      'checkpoint:plan-gate',
      `checkpoint: plan-gate\n\nProposed plan: renderer-only mailbox stream for mentored Runs.\n\n${LONG_PAYLOAD}`
    ),
    message(
      'm2',
      2,
      MENTOR,
      `run:${RUN_ID}`,
      'Re: checkpoint:plan-gate',
      'verdict: revise\ncheckpoint: plan-gate\n\nTighten the parser to strict leading headers and prove the Electron path.'
    ),
    message(
      'm3',
      3,
      WORKER,
      MENTOR,
      'checkpoint:plan-gate',
      'checkpoint: plan-gate\n\nRevised plan: strict leading-line headers, tri-state pair lookup, collapsed payloads.'
    ),
    message(
      'm4',
      4,
      MENTOR,
      `run:${RUN_ID}`,
      'Re: checkpoint:plan-gate',
      'verdict: go\ncheckpoint: plan-gate\n\nPlan approved. Proceed; pause at Milestone and Pre-Delivery.'
    ),
    message(
      'm5',
      5,
      WORKER,
      MENTOR,
      'checkpoint:milestone',
      'checkpoint: milestone\n\nParser, page wiring and targeted Vitest are green.'
    ),
    message(
      'm6',
      6,
      MENTOR,
      WORKER,
      'Re: checkpoint:milestone',
      'verdict: go\ncheckpoint: milestone\n\nMilestone accepted.'
    ),
    message(
      'm7',
      7,
      WORKER,
      MENTOR,
      'checkpoint:pre-delivery',
      `checkpoint: pre-delivery\n\nAll renderer changes are in place; requesting Pre-Delivery clearance.\n\n${GIT_PAYLOAD}`
    ),
    message(
      'm8',
      8,
      MENTOR,
      `run:${RUN_ID}`,
      'Re: checkpoint:pre-delivery',
      'verdict: go\ncheckpoint: pre-delivery\n\nPre-Delivery cleared for review.'
    ),
    message(
      'm9',
      9,
      MENTOR,
      `run:${RUN_ID}`,
      'Mentor released for delivery',
      'Pair released after the final verdict.'
    )
  ]
}

function runtimeReplies(): Record<string, unknown> {
  return {
    'orchestration.runList': {
      runs: [
        {
          id: RUN_ID,
          objective: 'Mentored pair: runs mailbox evidence',
          created_at: '2026-01-02T21:00:00Z',
          updated_at: '2026-01-02T21:40:00Z'
        }
      ],
      nextCursor: null
    },
    'orchestration.peerList': { schemaVersion: 1, launches: [], nextCursor: null },
    'orchestration.mentoredPairList': {
      pairs: [
        {
          worktreeId: 'fix/runs-mailbox-evidence',
          runId: RUN_ID,
          worker: {
            handle: WORKER,
            ptyId: 'pty-worker-e2e',
            incarnationId: null,
            executionHostId: null
          },
          mentor: {
            handle: MENTOR,
            ptyId: 'pty-mentor-e2e',
            incarnationId: null,
            executionHostId: null
          },
          workerAgent: 'codex',
          mentorAgent: 'claude',
          mentorModel: 'claude-opus-4-1',
          layout: 'split',
          status: 'released',
          source: 'auto_evolve',
          releasedAt: 1767220000000,
          lastTurnCount: 9,
          barDismissed: false,
          createdAt: 1767219000000,
          updatedAt: 1767220000000
        }
      ]
    },
    'orchestration.inbox': { messages: mailboxMessages() },
    'orchestration.workerList': {
      workers: [],
      counts: {},
      page: { limit: 50, total: 0, hasMore: false, nextCursor: null }
    },
    'orchestration.boardInspect': {
      __runtimeError: { code: 'board_disabled', message: 'Shared Board is off for this Run' }
    }
  }
}

async function installRuntimeReplies(
  app: ElectronApplication,
  replies: Record<string, unknown>
): Promise<void> {
  await app.evaluate(({ ipcMain }, fixtures) => {
    const isRuntimeError = (value: unknown): value is { code: string; message: string } =>
      typeof value === 'object' &&
      value !== null &&
      typeof Reflect.get(value, 'code') === 'string' &&
      typeof Reflect.get(value, 'message') === 'string'
    ipcMain.removeHandler('runtime:call')
    ipcMain.handle('runtime:call', (_event, args: { method?: string }) => {
      const reply = args?.method ? fixtures[args.method] : undefined
      if (reply && typeof reply === 'object' && '__runtimeError' in reply) {
        const error: unknown = Reflect.get(reply, '__runtimeError')
        if (isRuntimeError(error)) {
          return { ok: false, error }
        }
      }
      if (reply !== undefined) {
        return { ok: true, result: reply }
      }
      return {
        ok: false,
        error: {
          code: 'unsupported',
          message: `the mailbox fixture does not answer ${String(args?.method)}`
        }
      }
    })
  }, replies)
}

async function openRunsPage(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__store!.getState().openRunsPage()
  })
}

test('Runs shows a mentored Run mailbox stream with checkpoints and pair drawer (#810)', async ({
  electronApp,
  orcaPage
}) => {
  test.setTimeout(180_000)
  await waitForSessionReady(orcaPage)
  await expect
    .poll(async () => orcaPage.evaluate(() => Boolean(window.__store)), { timeout: 30_000 })
    .toBe(true)
  const evidence = await startScenarioEvidence({ page: orcaPage, electronApp, slug: SLUG })
  try {
    await installRuntimeReplies(electronApp, runtimeReplies())
    await openRunsPage(orcaPage)
    await orcaPage.locator('[data-runs-rail-tab="runs"]').click()
    await orcaPage.locator(`[data-runs-run="${RUN_ID}"]`).click()

    const panel = orcaPage.locator('[data-runs-tabpanel="messages"]')
    await expect(panel).toBeVisible({ timeout: 60_000 })
    await expect(orcaPage.locator('[data-run-pair-badge]')).toContainText('released')
    await expect(orcaPage.locator('[data-runs-run-pair="mentored"]')).toBeVisible()
    await expect(orcaPage.locator('[data-runs-tab="messages"]')).toContainText('Messages (9)')
    await expect(orcaPage.locator('[data-runs-tab="board"]')).toContainText('Board (OFF)')
    await expect(orcaPage.locator('[data-runs-tab="workers"]')).toContainText('Workers (0)')
    await expect(orcaPage.locator('[data-runs-run-board-state]')).toHaveAttribute(
      'data-runs-run-board-state',
      'disabled'
    )

    await expect(orcaPage.locator('[data-mailbox-checkpoint-divider="plan-gate"]')).toBeVisible()
    await expect(orcaPage.locator('[data-mailbox-verdict-badge="revise"]')).toBeVisible()
    await expect(orcaPage.locator('[data-mailbox-verdict-badge="go"]').first()).toBeVisible()
    await expect(orcaPage.locator('[data-checkpoint-status="pre-delivery"]')).toContainText('GO')
    await expect(orcaPage.locator('[data-pair-endpoints]')).toBeVisible()
    await expect(orcaPage.locator('[data-protocol-truth]')).toContainText('mailbox messages')
    await expect(orcaPage.locator('[data-readonly-footer]')).toContainText('Read-only observation')
    await expect(orcaPage.locator('[data-readonly-footer]')).toContainText('orchestration.inbox')

    const payloadToggle = orcaPage.locator(`[data-mailbox-payload-toggle="m1"]`)
    await expect(payloadToggle).toContainText('Show payload')
    await payloadToggle.click()
    await expect(orcaPage.locator('[data-mailbox-message="m1"] pre').last()).toContainText(
      'Files to touch:'
    )
    await evidence.capture(
      '01-messages-wide.png',
      'Runs detail for a released mentored Run: Messages tab active, Board honestly OFF, Workers 0, mailbox stream with plan-gate REVISE then GO, expanded payload and Pair & Checkpoints drawer.'
    )

    const startingBounds = await electronApp.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      return window ? window.getBounds() : null
    })
    await resizeWindowWidth(electronApp, 1000)
    await expect
      .poll(async () => orcaPage.evaluate(() => window.innerWidth), { timeout: 10_000 })
      .toBe(1000)
    if (!(await orcaPage.locator('[data-runs-detail-pane]').isVisible())) {
      await orcaPage.locator(`[data-runs-run="${RUN_ID}"]`).click()
    }
    await expect(panel).toBeVisible()
    const stream = orcaPage.locator('[data-mailbox-stream]')
    const drawer = orcaPage.locator('[data-pair-checkpoints-drawer]')
    await stream.scrollIntoViewIfNeeded()
    const streamBox = await measuredBox(stream)
    const drawerBox = await measuredBox(drawer)
    expect(drawerBox.y).toBeGreaterThanOrEqual(streamBox.y + streamBox.height - 2)
    expect(await countCellsOverflowing(orcaPage)).toBe(0)
    await evidence.capture(
      '02-messages-narrow.png',
      'Same mentored mailbox below the 46rem Runs container breakpoint: stream and Pair & Checkpoints drawer stack without horizontal clipping.'
    )
    if (startingBounds) {
      await resizeWindowWidth(electronApp, startingBounds.width)
    }

    await evidence.finish({
      slug: SLUG,
      issue: 810,
      command: COMMAND,
      notCaptured: [
        'Renderer fixture only: runtime:call replies for runList, peerList, mentoredPairList, inbox, workerList and boardInspect are synthetic; no live pair, terminal, model turn, board post or delivery ran.',
        'The stills prove the rendered mailbox/checkpoint/pair-drawer surface; they do not prove the Python mentor loop or checkpoint.py delivery.',
        ...(evidence.recordingEnabled
          ? []
          : ['No clip: ORCA_E2E_EVIDENCE_RECORDING was not set for this run; stills only.'])
      ],
      note: 'Compare against swarm/docs/design/assets/runs-mentored-messages-preview.png: Mentor badge, honest Board OFF, Messages/Board/Workers segmented counts, WK/MT roles, checkpoint dividers, REVISE/GO verdict emphasis, collapsed payload expansion, Pair & Checkpoints drawer and read-only footer are the issue-810 acceptance elements.'
    })
  } catch (error) {
    await evidence.abort()
    throw error
  }
})
