import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { Page } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'
import { openSidebarWorkspaceComposer } from './helpers/sidebar-project-dialog'
import { waitForActiveWorktree, waitForSessionReady } from './helpers/store'

/**
 * Issue #141 (D6), in the real renderer: the Peer composer → `orchestration.peer.v1` launch →
 * Runs view → `peerStop` path, end to end.
 *
 * What this covers that the component tests cannot: the renderer, the preload IPC, the main-process
 * runtime, the real orchestration database and the supervised scheduler process are all real. The
 * launch is submitted exactly as a user submits it (two deliberate clicks: `Review Peer trial`, then
 * `Launch trial`), the trial header reads the bridge's own projection, and `Stop trial` reaches the
 * real process group.
 *
 * The scheduler here is a **stub script**, not the Python Runner: it writes the versioned
 * `journal.v1.jsonl` the bridge projects and exits on SIGTERM. So this is an **I**-level wiring
 * proof (native bridge + renderer), not an **L**-level trial: no Worker, no Run, no model turn, no
 * controller terminal and no spend. The Runner's own scheduling is covered by D4's Python tests, and
 * the native bridge by N2's isolated test.
 *
 * Deliberately not claimed here: that a real trial creates Runs and worktrees (that needs the Python
 * Runner and a deployment, A1), that the Board has content (no Worker posts), and that usage is
 * complete (no provider session). The Board tab is not reachable without a Run, which is itself the
 * honest state this spec asserts.
 */
const STUB_SCHEDULER = `#!/bin/sh
# Minimal stand-in for swarm/peer_runner.py: report the states the bridge projects, then wait for
# the supervisor's SIGTERM and record quiescence before exiting.
state_dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --state-dir) state_dir="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ -z "$state_dir" ]; then
  exit 2
fi
journal="$state_dir/journal.v1.jsonl"
write_state() {
  printf '{"schemaVersion":1,"state":"%s","observedAt":"%s"}\\n' "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$journal"
}
write_state prepared
write_state running
trap 'write_state quiescent; exit 0' TERM INT
while :; do
  sleep 1
done
`

/**
 * Optional B-lane stills (`ORCA_CAPTURE_EVIDENCE=1`), the same convention as
 * `swarm-launch-terms-form.spec.ts`. They document the M3 minimum states; without the env var the
 * spec leaves no files behind.
 */
const EVIDENCE_DIR =
  process.env.ORCA_CAPTURE_EVIDENCE === '1'
    ? path.join(process.cwd(), 'pr-evidence', 'issue-141-peer-composer-runs-board-ui')
    : null

async function capture(page: Page, name: string): Promise<void> {
  if (!EVIDENCE_DIR) {
    return
  }
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await page.screenshot({ path: path.join(EVIDENCE_DIR, name), fullPage: false })
}

type Fixture = {
  root: string
  profileJson: string
  workingDir: string
  archiveDir: string
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function buildFixture(): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-peer-'))
  const workingDir = path.join(root, 'trial')
  const archiveDir = path.join(root, 'archive')
  mkdirSync(workingDir, { recursive: true })
  mkdirSync(archiveDir, { recursive: true })

  const schedulerPath = path.join(root, 'stub-scheduler.sh')
  writeFileSync(schedulerPath, STUB_SCHEDULER)
  chmodSync(schedulerPath, 0o755)

  const bearerPath = path.join(root, 'control-plane.bearer')
  writeFileSync(bearerPath, 'e2e-not-a-real-bearer\n', { mode: 0o600 })

  const policy = `${JSON.stringify(
    {
      schemaVersion: 1,
      peerTrialScheduler: { command: schedulerPath, args: [] },
      controlPlane: { url: 'http://127.0.0.1:9/', bearerFile: bearerPath }
    },
    null,
    2
  )}\n`
  const policyPath = path.join(root, 'policy.json')
  writeFileSync(policyPath, policy)

  // A grant document is only pinned by hash here; the stub never reads it. The real Runner reads the
  // recorded grant, which is why the shape is not invented in this fixture.
  const grant = '{"grantId":"e2e-grant","objectiveText":"e2e stub trial"}\n'
  const grantPath = path.join(root, 'grant.json')
  writeFileSync(grantPath, grant)

  const prompt = 'E2E stub trial: no model call.'
  const profile = {
    schemaVersion: 1,
    profileId: 'e2e-stub',
    plan: {
      trialIdPrefix: 'e2e',
      task: { prompt, promptSha256: sha256(prompt) },
      runtime: { cli: 'orca', profile: 'e2e/stub' },
      baseline: { repo: root, baseSha: 'a'.repeat(40), scaffoldSha: 'b'.repeat(40) },
      limits: {
        controllerLimit: 2,
        launchSkewMs: 0,
        startupTimeoutMs: 30_000,
        trialDeadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
        stopGraceMs: 10_000,
        evaluatorDrainMs: 0
      },
      budget: { maxSubmissions: 1 },
      evaluator: null,
      selection: { direction: 'minimize', tieBreak: ['earliestAccepted', 'candidateSha256'] },
      defaultWorkerDurationMs: 600_000,
      maxWorkerDurationMs: 1_800_000
    },
    peers: {
      max: 2,
      teamGrantRef: { path: grantPath, sha256: sha256(grant) },
      independentGrants: [
        { memberId: 'alpha', grantRef: { path: grantPath, sha256: sha256(grant) } }
      ]
    },
    launch: {
      workingDir,
      archiveDir,
      authorization: { refs: [{ path: policyPath, sha256: sha256(policy) }] }
    }
  }
  return { root, profileJson: JSON.stringify(profile), workingDir, archiveDir }
}

async function setPeerProfile(page: Page, profileJson: string): Promise<void> {
  await page.evaluate(async (value) => {
    await window.__store!.getState().updateSettings({ peerLaunchProfile: value })
  }, profileJson)
}

test('Peer composer launches a supervised trial, observes it, and stops it for real', async ({
  orcaPage
}) => {
  test.skip(process.platform === 'win32', 'the stub scheduler is a /bin/sh script')
  test.setTimeout(240_000)
  const fixture = buildFixture()

  try {
    await waitForSessionReady(orcaPage)
    await waitForActiveWorktree(orcaPage)
    await setPeerProfile(orcaPage, fixture.profileJson)

    await openSidebarWorkspaceComposer(orcaPage)
    // Why not the dialog's accessible name: it follows the primary action, and in Peer mode that is
    // `Review Peer trial`. The mode block is the stable hook.
    const dialog = orcaPage.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await dialog.getByPlaceholder(/Type a name/i).fill(`peer-e2e-${Date.now()}`)
    await dialog.getByRole('button', { name: /Peer Swarm/ }).click()
    await expect(dialog.locator('[data-new-workspace-peer]')).toBeVisible()

    // The resolved trial is shown before anything starts: counts, deadline, and the profile name.
    const summary = dialog.locator('[data-peer-trial-summary]')
    await expect(summary).toContainText('2 peers · Board ON · 1 Run · 2 worktrees')
    await expect(dialog.locator('[data-new-workspace-peer]')).toContainText('e2e-stub')
    await expect(dialog.locator('[data-new-workspace-peer]')).toContainText(
      'not a cost authorization'
    )

    // Two deliberate actions: review, then launch.
    const review = dialog.getByRole('button', { name: /Review Peer trial/ })
    await expect(review).toBeEnabled({ timeout: 30_000 })
    await capture(orcaPage, '01-scenario-composer-peer-mode.png')
    await review.click()
    const confirm = dialog.locator('[data-peer-launch-confirm]')
    await expect(confirm).toBeVisible()
    await expect(confirm).toContainText('Launch trial')
    await capture(orcaPage, '02-scenario-peer-launch-confirm.png')
    await dialog.locator('[data-peer-launch-confirm-submit]').click()

    // The composer closes and the Runs view opens on the accepted launch.
    await expect(dialog).toBeHidden({ timeout: 60_000 })
    const panel = orcaPage.locator('[data-peer-trial-panel]')
    await expect(panel).toBeVisible({ timeout: 60_000 })
    await expect(panel).toContainText('e2e-team2-w2')

    // Observation comes from the bridge's projection of the stub's journal, not from the UI.
    await expect(panel).toHaveAttribute('data-peer-trial-tone', 'live', { timeout: 60_000 })
    await expect(panel).toContainText('journal runner_journal')
    await expect(panel).toContainText('scheduler running')
    await capture(orcaPage, '03-scenario-runs-trial-panel.png')

    // The catalogue is the host's own Runs, not a filtered view of this trial: the trial reports
    // counts, not Run ids, and this stub schedules none. The database's legacy inspect-only Run is
    // what a fresh profile actually holds, so assert that instead of inventing an empty host.
    const catalogue = orcaPage.locator('[data-runs-catalogue]')
    await expect(catalogue).toContainText('run_legacy_local')
    await expect(orcaPage.locator('[data-runs-detail]')).toHaveCount(0)

    // Reading that Run's Board is the observer path: a Run without Board configuration is
    // `board_disabled`, which the panel must show as "no Board", never as an empty Board.
    await catalogue.getByRole('button', { name: /Legacy orchestration state/ }).click()
    await orcaPage.getByRole('tab', { name: 'Board' }).click()
    await expect(orcaPage.locator('[data-run-board-panel]')).toContainText('no shared Board')
    await capture(orcaPage, '04-scenario-board-not-configured.png')

    // Stop: an explicit reason, then the accepted request. Quiescence is a separately observed fact.
    await orcaPage.locator('[data-peer-trial-stop="request"]').click()
    await orcaPage
      .getByLabel('Reason for stopping this trial')
      .fill('e2e: stop after observing the launch')
    await orcaPage.locator('[data-peer-trial-stop="confirm"]').click()
    await expect(orcaPage.locator('[data-peer-trial-stop-message]')).toContainText(
      'quiescence has to be observed'
    )
    // The stub records `quiescent` on SIGTERM, so the projected trial state moves — the label is
    // derived from the journal, and a dead scheduler is still not reported as a finished trial.
    await expect(panel).toContainText('Stop requested', { timeout: 60_000 })
    await expect(panel).toContainText('journal runner_journal')
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})
