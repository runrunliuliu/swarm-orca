/**
 * `taskWorkbench:retrospective` end to end (issue #123): renderer → preload → main → the archive on
 * disk. There is no face yet (next issue), so the assertions are the channel's answer and each image
 * shows that raw answer in a spec-injected panel — not product UI.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page } from '@stablyai/playwright-test'
import { test, expect } from './helpers/orca-app'
import { startScenarioEvidence } from './helpers/evidence-capture'

const ISSUE = 123
const DECLARED_NONE_ISSUE = 124
const NEVER_REGISTERED_ISSUE = 999
const GENERATED_AT = '2026-12-01T05:00:00Z'
const STORED_WORKTREE = '00000000-0000-4000-8000-000000000000::/workspace/example'
const SLUG = 'task-workbench-retrospective-ipc'
const COMMAND =
  'DISPLAY=:97 ORCA_BACKGROUND_LAUNCH=1 ORCA_CAPTURE_EVIDENCE=1 node node_modules/@playwright/test/cli.js test --config tests/playwright.config.ts --project=electron-headless tests/e2e/task-workbench-retrospective-ipc.spec.ts --workers=1'

const archiveRoot = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-retrospective-'))
const attemptDirectory = path.join(archiveRoot, 'issue-123-first')

function digest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function writeAttempt(): { reportPath: string } {
  mkdirSync(attemptDirectory, { recursive: true })
  const gaps = ['one store missing', 'no trae transcript']
  const facts = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      issue: 'acme/repo#123',
      worktree: '/workspace/example',
      completeness: { verdict: 'partial', gaps }
    })
  )
  const report = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      issue: 'acme/repo#123',
      generated_at: GENERATED_AT,
      facts: { path: 'issue-facts.json', sha256: digest(facts) },
      completeness: { verdict: 'partial', gaps },
      summary_metrics: { sessions_count: 1, total_turns: 2 },
      token_usage_groups: [],
      findings: [
        {
          id: 'F-01',
          title: 'a cause',
          dimension: 'system_defect',
          category: 'code_defect',
          severity: 'low',
          root_cause: 'because',
          evidence_pointers: [],
          measured_waste: { turns: 1, wall_seconds: 0 },
          proposal: {
            target_path: 'swarm/AGENTS.md',
            change_summary: 'change it',
            verification_metric: 'bare `sync` calls: 0'
          }
        }
      ],
      not_applied: true
    })
  )
  writeFileSync(path.join(attemptDirectory, 'issue-facts.json'), facts)
  const reportPath = path.join(attemptDirectory, 'report.json')
  writeFileSync(reportPath, report)
  const rows = [
    {
      schema_version: 1,
      kind: 'retrospective',
      issue: ISSUE,
      worktree: STORED_WORKTREE,
      path: attemptDirectory,
      attempt: 'issue-123-first',
      generated_at: GENERATED_AT,
      recorded_at: '2026-12-01T05:01:00Z',
      report: { name: 'report.json', sha256: digest(report), bytes: report.length },
      facts: { name: 'issue-facts.json', sha256: digest(facts), bytes: facts.length },
      completeness: 'partial',
      findings: { count: 1, by_severity: { low: 1 } }
    },
    {
      schema_version: 1,
      kind: 'retrospective-none',
      issue: DECLARED_NONE_ISSUE,
      worktree: STORED_WORKTREE,
      recorded_at: '2026-12-01T05:02:00Z',
      reason: 'no sessions were readable for this issue'
    }
  ]
  writeFileSync(
    path.join(archiveRoot, 'retrospective-index.jsonl'),
    `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
  )
  return { reportPath }
}

const { reportPath } = writeAttempt()

test.afterAll(() => {
  rmSync(archiveRoot, { recursive: true, force: true })
})

/** Render one raw channel answer so the image carries the fact, not just the app shell. */
async function showAnswer(page: Page, title: string, answer: unknown): Promise<void> {
  await page.evaluate(
    ({ heading, body }) => {
      document.getElementById('retrospective-evidence')?.remove()
      const panel = document.createElement('pre')
      panel.id = 'retrospective-evidence'
      panel.style.cssText = `
        position:fixed;inset:16px;z-index:2147483647;margin:0;padding:16px;overflow:auto;
        white-space:pre-wrap;overflow-wrap:anywhere;border-radius:8px;
        background:#0b1020;color:#e6edf3;font:12px/1.5 ui-monospace,SFMono-Regular,monospace`
      panel.textContent = `${heading}\n\n${body}`
      document.body.appendChild(panel)
    },
    { heading: title, body: JSON.stringify(answer, null, 2) }
  )
}

function hideAnswer(page: Page): Promise<void> {
  return page.evaluate(() => {
    document.getElementById('retrospective-evidence')?.remove()
  })
}

test.use({
  // Why: the channel reads a temp archive, not the seeded repo; the app still has to be a real one.
  seedTestRepo: false,
  testRepoPath: '',
  orcaAppExtraEnv: {
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_RETROSPECTIVE_ARCHIVE_ROOT: archiveRoot
  }
})

test.describe('configured archive root', () => {
  test('answers archived / unreadable / mismatch / none / unknown from the real main process', async ({
    electronApp,
    orcaPage
  }) => {
    const pageErrors: string[] = []
    orcaPage.on('pageerror', (error) => pageErrors.push(error.message))
    const evidence = await startScenarioEvidence({ page: orcaPage, electronApp, slug: SLUG })
    try {
      const shell = await electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((window) => ({
          visible: window.isVisible(),
          focused: window.isFocused()
        }))
      )
      expect(shell.every((window) => !window.visible && !window.focused)).toBe(true)

      // 1. archived: both digests still match, so the verified report is the answer.
      const archived = await orcaPage.evaluate(
        (issue) => window.api.taskWorkbench.retrospective({ issue }),
        ISSUE
      )
      expect(archived.state).toBe('archived')
      expect(archived.reports).toHaveLength(1)
      expect(archived.reports[0]?.state).toBe('ok')
      expect(archived.reports[0]?.line).toBe(1)
      expect(archived.reports[0]?.completeness).toEqual({
        verdict: 'partial',
        gaps: ['one store missing', 'no trae transcript']
      })
      expect(archived.reports[0]?.completeness?.gaps).toHaveLength(2)
      await showAnswer(orcaPage, `1/${6} archived — issue #${ISSUE}`, archived)
      await evidence.capture(
        `${SLUG}/01-scenario-archived.png`,
        'the archived answer: verdict partial with two gaps, measured from the verified report.json',
        { locator: orcaPage.locator('#retrospective-evidence') }
      )
      await hideAnswer(orcaPage)

      // 2. unreadable: the named file is gone; the row keeps its recorded identity, not a blank report.
      unlinkSync(reportPath)
      const unreadable = await orcaPage.evaluate(
        (issue) => window.api.taskWorkbench.retrospective({ issue }),
        ISSUE
      )
      expect(unreadable.state).toBe('unverified')
      expect(unreadable.unverified).toHaveLength(1)
      expect(unreadable.unverified[0]?.state).toBe('unreadable')
      expect(unreadable.unverified[0]?.reasons).toContain('report_missing')
      expect(unreadable.unverified[0]?.document).toBeNull()
      await showAnswer(orcaPage, `2/${6} unreadable — report.json removed`, unreadable)
      await evidence.capture(
        `${SLUG}/02-scenario-unreadable.png`,
        'the unreadable answer: state unverified, reason report_missing, no report body',
        { locator: orcaPage.locator('#retrospective-evidence') }
      )
      await hideAnswer(orcaPage)

      // 3. mismatch: bytes changed under the recorded digest; the new bytes are not laundered in.
      writeFileSync(reportPath, JSON.stringify({ schema_version: 1, issue: 'acme/repo#123' }))
      const mismatch = await orcaPage.evaluate(
        (issue) => window.api.taskWorkbench.retrospective({ issue }),
        ISSUE
      )
      expect(mismatch.state).toBe('unverified')
      expect(mismatch.unverified[0]?.state).toBe('mismatch')
      expect(mismatch.unverified[0]?.reasons).toContain('report_sha256_mismatch')
      expect(mismatch.unverified[0]?.document).toBeNull()
      await showAnswer(orcaPage, `3/${6} mismatch — report.json bytes changed`, mismatch)
      await evidence.capture(
        `${SLUG}/03-scenario-mismatch.png`,
        'the mismatch answer: recomputed sha256 differs, and no document is published',
        { locator: orcaPage.locator('#retrospective-evidence') }
      )
      await hideAnswer(orcaPage)

      // 4. none: the declaration's reason is echoed verbatim.
      const none = await orcaPage.evaluate(
        (issue) => window.api.taskWorkbench.retrospective({ issue }),
        DECLARED_NONE_ISSUE
      )
      expect(none.state).toBe('none')
      expect(none.answer).toBe('none (no sessions were readable for this issue)')
      await showAnswer(orcaPage, `4/${6} none — issue #${DECLARED_NONE_ISSUE}`, none)
      await evidence.capture(
        `${SLUG}/04-scenario-none.png`,
        'the none answer: an explicit declaration, with its reason unchanged',
        { locator: orcaPage.locator('#retrospective-evidence') }
      )
      await hideAnswer(orcaPage)

      // 5. unknown: nobody declared anything for this issue; that is not "no findings".
      const unknown = await orcaPage.evaluate(
        (issue) => window.api.taskWorkbench.retrospective({ issue }),
        NEVER_REGISTERED_ISSUE
      )
      expect(unknown.state).toBe('unknown')
      expect(unknown.answer).toContain(
        `no retrospective report registered for issue ${NEVER_REGISTERED_ISSUE}`
      )
      await showAnswer(orcaPage, `5/${6} unknown — issue #${NEVER_REGISTERED_ISSUE}`, unknown)
      await evidence.capture(
        `${SLUG}/05-scenario-unknown.png`,
        'the unknown answer: nothing was ever declared, which is distinct from none and from archived',
        { locator: orcaPage.locator('#retrospective-evidence') }
      )
      await hideAnswer(orcaPage)

      // 6. disabled: the archive root is no longer configured. Cleared in the main process so the
      // resolver reads the same variable a deployment would leave unset; `unknown` would be a lie.
      await electronApp.evaluate(() => {
        delete process.env.ORCA_RETROSPECTIVE_ARCHIVE_ROOT
      })
      const disabled = await orcaPage.evaluate(
        (issue) => window.api.taskWorkbench.retrospective({ issue }),
        ISSUE
      )
      expect(disabled.state).toBe('disabled')
      expect(disabled.state).not.toBe('unknown')
      expect(disabled.answer).toContain('ORCA_RETROSPECTIVE_ARCHIVE_ROOT')
      expect(disabled.reports).toEqual([])
      await showAnswer(orcaPage, '6/6 未启用 — ORCA_RETROSPECTIVE_ARCHIVE_ROOT unset', disabled)
      await evidence.capture(
        `${SLUG}/06-scenario-disabled.png`,
        'the disabled answer: 未启用 with the missing configuration named, which is not unknown',
        { locator: orcaPage.locator('#retrospective-evidence') }
      )
      await hideAnswer(orcaPage)

      expect(pageErrors).toEqual([])
      const written = await evidence.finish({
        slug: SLUG,
        issue: ISSUE,
        command: COMMAND,
        notCaptured: [
          'no product UI: the retrospective face belongs to the next issue, so every image is the raw channel answer in a spec-injected panel',
          'remote execution host: this channel reads only the client-local archive root; no paired-host run',
          'no recording: ORCA_E2E_EVIDENCE_RECORDING was not set, so the package has images only'
        ],
        note: 'one app launch: the archive root is set for scenarios 1-5 and deleted from the main process env for the disabled answer'
      })
      expect(written?.manifestPath).toBeTruthy()
    } finally {
      await evidence.abort()
    }
  })
})
