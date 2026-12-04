import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ElectronApplication } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'
import { startScenarioEvidence } from './helpers/evidence-capture'
import { openSidebarWorkspaceComposer } from './helpers/sidebar-project-dialog'
import { waitForActiveWorktree, waitForSessionReady } from './helpers/store'

/**
 * Issue #168, in the real renderer: create a task draft → host review → confirm → Runs.
 *
 * What this covers that the component tests cannot: the renderer's compose client, the preload IPC,
 * the main process, the real orchestration database (drafts, operations, snapshots) and the pinned
 * scheduler start. The host policy, the approved grant record and the scheduler are **fixtures**
 * written by this spec; the scheduler is a `/bin/sh` stub, so this is an **I**-level wiring proof,
 * not an **L**-level trial.
 *
 * The two screens this exercises are the ones #168 is about: no launch document is typed anywhere,
 * the task is edited as a task, and the confirm panel shows what the host resolved.
 *
 * Evidence uses the repository's B lane (`helpers/evidence-capture.ts`). Run it as:
 *
 *   DISPLAY=:97 SKIP_BUILD=1 ORCA_CAPTURE_EVIDENCE=1 ORCA_E2E_EVIDENCE_RECORDING=1 \
 *     node node_modules/playwright/cli.js test --config tests/playwright.config.ts \
 *     --project electron-headless --workers=1 tests/e2e/peer-compose-task-launch-ui.spec.ts
 *
 * Without `ORCA_CAPTURE_EVIDENCE` it is an ordinary A-lane test and leaves no files behind.
 */
const SLUG = 'issue-168-peer-compose-task-launch'
const APPROVED_PROMPT = 'E2E compose: draft, review, confirm. No model call.'
const UNAPPROVED_PROMPT = 'E2E compose: a task nobody approved.'

const COMMAND =
  'DISPLAY=:97 SKIP_BUILD=1 ORCA_CAPTURE_EVIDENCE=1 ORCA_E2E_EVIDENCE_RECORDING=1 ' +
  'node node_modules/playwright/cli.js test --config tests/playwright.config.ts ' +
  '--project electron-headless --workers=1 tests/e2e/peer-compose-task-launch-ui.spec.ts'

const STUB_SCHEDULER = `#!/bin/sh
# Stand-in for swarm/peer_runner.py under the versioned handoff (#168). It reads the launch id and
# state directory from the argv the bridge built, records the two journal states the Runs header
# projects, and stays alive until the supervisor stops it.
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
  printf '{"schemaVersion":1,"state":"%s","event":"%s","observedAt":"%s"}\\n' "$1" "\${2:-recorded}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$journal"
}
write_state prepared trial_prepared
write_state running provisioned
trap 'write_state quiescent trial_stopping; exit 0' TERM INT
while :; do
  sleep 1
done
`

const PRESET = {
  presetId: 'e2e-default',
  label: 'E2E default',
  runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.6-sol' },
  peers: { max: 4, suggested: 2 },
  boardSuggested: true,
  durationMinutes: { suggested: 30, max: 120 },
  limits: {
    controllerLimit: 2,
    launchSkewMs: 0,
    startupTimeoutMs: 30_000,
    stopGraceMs: 5_000,
    evaluatorDrainMs: 0
  },
  budget: { maxSubmissions: 2, maxCostUnits: null },
  evaluator: null,
  selection: { direction: 'minimize', tieBreak: ['earliestAccepted', 'candidateSha256'] }
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'e2e',
      GIT_AUTHOR_EMAIL: 'e2e@example.invalid',
      GIT_COMMITTER_NAME: 'e2e',
      GIT_COMMITTER_EMAIL: 'e2e@example.invalid'
    }
  })
    .toString()
    .trim()
}

type Fixture = {
  root: string
  policyPath: string
  headSha: string
  grantId: string
  cleanup: () => void
}

/**
 * A host-shaped fixture: one approved repo (a real git repo, because the review resolves the base
 * ref to a full commit), a persistent archive root, a pinned scheduler policy that speaks
 * `inputSchema: 2`, and one approved grant whose objective is the approved task text.
 *
 * The grant record is a real `start_grant` submission record: compose matches it by objective hash
 * and never mints one, so a fixture that skipped the shape would not exercise the path.
 */
function buildFixture(): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-peer-compose-'))
  const workspaceRoot = path.join(root, 'workspaces')
  const archiveRoot = path.join(root, 'archive')
  const repoPath = path.join(root, 'repo')
  for (const directory of [workspaceRoot, archiveRoot, repoPath]) {
    mkdirSync(directory, { recursive: true })
  }
  git(repoPath, 'init', '-q', '-b', 'main')
  writeFileSync(path.join(repoPath, 'README.md'), 'e2e fixture\n')
  git(repoPath, 'add', 'README.md')
  git(repoPath, 'commit', '-q', '-m', 'base')
  const headSha = git(repoPath, 'rev-parse', 'HEAD')

  const schedulerPath = path.join(root, 'stub-scheduler.sh')
  writeFileSync(schedulerPath, STUB_SCHEDULER)
  chmodSync(schedulerPath, 0o755)
  const bearerPath = path.join(root, 'control-plane.bearer')
  writeFileSync(bearerPath, 'e2e-not-a-real-bearer\n', { mode: 0o600 })

  const schedulerPolicy = `${JSON.stringify(
    {
      schemaVersion: 1,
      peerTrialScheduler: { command: schedulerPath, args: [], inputSchema: 2 },
      controlPlane: { url: 'http://127.0.0.1:9/', bearerFile: bearerPath }
    },
    null,
    2
  )}\n`
  const schedulerPolicyPath = path.join(root, 'scheduler-policy.json')
  writeFileSync(schedulerPolicyPath, schedulerPolicy)

  const grantId = '6f0a4e2c-2c4b-4a1f-9d3c-1b2a3c4d5e6f'
  const grantRecord = `${JSON.stringify(
    {
      schemaVersion: 1,
      kind: 'start_grant',
      grantId,
      objectiveText: APPROVED_PROMPT,
      // The same rule the host applies: sha256(JSON.stringify(text)).
      objectiveHash: sha256(JSON.stringify(APPROVED_PROMPT)),
      taskSource: { path: path.join(root, 'task.json'), sha256: 'd'.repeat(64) },
      authorizationRefs: [],
      maxWorkers: 4,
      repos: [{ repoId: 'e2e-repo', worktreeIds: null }],
      writableRoots: ['/tmp'],
      spend: { kind: 'none' },
      deadline: new Date(Date.now() + 7 * 24 * 3_600_000).toISOString(),
      mintedAt: new Date().toISOString(),
      executionAuthorized: false
    },
    null,
    2
  )}\n`
  const grantPath = path.join(root, 'grant-record.json')
  writeFileSync(grantPath, grantRecord)

  const hostPolicy = `${JSON.stringify(
    {
      schemaVersion: 1,
      policyId: 'e2e-host',
      archiveRoot,
      schedulerPolicies: [{ path: schedulerPolicyPath, sha256: sha256(schedulerPolicy) }],
      repos: [
        { repoId: 'e2e-repo', repoPath, workspaceRoot, scaffoldSha: headSha }
      ],
      presets: [PRESET],
      approvedGrants: [{ grantId, record: { path: grantPath, sha256: sha256(grantRecord) } }]
    },
    null,
    2
  )}\n`
  const policyPath = path.join(root, 'peer-compose-policy.json')
  writeFileSync(policyPath, hostPolicy)
  return {
    root,
    policyPath,
    headSha,
    grantId,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

const fixture = buildFixture()

/**
 * Put the approved grant into the host's own orchestration database.
 *
 * Why not mint it through the app: minting needs a live coordinator terminal, which a headless E2E
 * app does not have, and compose is explicitly not allowed to mint. The row this writes is exactly
 * what `start-grant-mint` stores (the full record), so compose still matches it by objective hash
 * and still refuses an absent, revoked or already-bound grant; nothing about the path under test is
 * stubbed by this insert.
 */
async function seedApprovedGrant(
  app: ElectronApplication,
  grantId: string,
  objectiveText: string,
  repoId: string
): Promise<void> {
  const userData = await app.evaluate(({ app: electronApp }) =>
    electronApp.getPath('userData')
  )
  const dbPath = path.join(userData, 'orchestration.db')
  const now = new Date().toISOString()
  const record = {
    schemaVersion: 1,
    kind: 'start_grant',
    grantId,
    objectiveText,
    objectiveHash: sha256(JSON.stringify(objectiveText)),
    taskSource: { path: path.join(fixture.root, 'task.json'), sha256: 'd'.repeat(64) },
    authorizationRefs: [],
    maxWorkers: 4,
    repos: [{ repoId, worktreeIds: null }],
    writableRoots: ['/tmp'],
    spend: { kind: 'none' },
    deadline: new Date(Date.now() + 7 * 24 * 3_600_000).toISOString(),
    minter: {
      terminalHandle: 'term-e2e-fixture',
      paneKey: 'pane-e2e-fixture',
      processIncarnation: 'incarnation-e2e-fixture',
      launchTokenHash: sha256('e2e-fixture-launch-token'),
      hostScope: { kind: 'local', hostId: 'e2e-host' }
    },
    mintedAt: now,
    executionAuthorized: false
  }
  const receipt = JSON.stringify(record).replace(/'/g, "''")
  execFileSync(
    'sqlite3',
    [
      dbPath,
      `INSERT OR REPLACE INTO start_grants (grant_id, receipt) VALUES ('${grantId}', '${receipt}');`
    ],
    { stdio: 'pipe' }
  )
}

// Why `orcaAppExtraEnv`: the host policy path is read by the main process, so it has to be in the
// Electron launch environment. The fixture is spec-scoped, so other specs never see it.
test.use({ orcaAppExtraEnv: { PEER_COMPOSE_HOST_POLICY: fixture.policyPath } })

test.afterAll(() => {
  fixture.cleanup()
})

/** What this stub-backed scenario does not observe, so the manifest does not imply more. */
function notCaptured(recordingEnabled: boolean): string[] {
  const gaps = [
    'The scheduler is a /bin/sh stub, not the Python Runner: no Worker, no controller terminal, no Run and no model turn are exercised, so the trial header reports the plan counts and the stub journal states only.',
    'The host policy, the approved grant record and the scaffold SHA are fixtures written by this spec. No deployment configuration was read, nothing was approved by a real authority, and no live Peer trial was started.',
    'The archive root is a temporary directory: no archive leaf was registered and no SHA256 read-back of archived evidence happened.',
    'No Board content: the trial starts no Worker, so nothing posts.',
    'Typed text and absolute fixture paths are visible in the stills and the clip: they are local evidence and were not redacted.',
    'The mode control\'s selected-segment highlight renders inverted in this build: measured in the same page, the unselected "Single agent" segment paints rgb(23, 23, 23) while the pressed "Peer Swarm" segment (which carries `bg-primary`) computes transparent. `aria-pressed` and `data-new-workspace-launch-mode` are correct and asserted, so this is a pre-existing styling defect of that control (#141 surface), not a #168 behaviour; the stills show it.',
    'Clip pacing is a sampling request, not a frame rate: a forced-paint capture can take most of a second while the renderer is busy, so the clip shows the states in order, not continuous motion.'
  ]
  if (!recordingEnabled) {
    gaps.push(
      'No clip: this run set ORCA_CAPTURE_EVIDENCE but not ORCA_E2E_EVIDENCE_RECORDING, so only stills were captured — an unobserved span, not a recording failure.'
    )
  }
  return gaps
}

test('a task draft is reviewed and confirmed on the host, with no launch document', async ({
  electronApp,
  orcaPage
}) => {
  test.skip(process.platform === 'win32', 'the stub scheduler is a /bin/sh script')
  test.setTimeout(240_000)
  const evidence = await startScenarioEvidence({ page: orcaPage, electronApp, slug: SLUG })
  try {
    await waitForSessionReady(orcaPage)
    await waitForActiveWorktree(orcaPage)
    await seedApprovedGrant(electronApp, fixture.grantId, APPROVED_PROMPT, 'e2e-repo')
    await openSidebarWorkspaceComposer(orcaPage)

    const dialog = orcaPage.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: /Peer Swarm/ }).click()
    const peer = dialog.locator('[data-new-workspace-peer]')
    await expect(peer).toBeVisible({ timeout: 30_000 })

    // Screen A: the task itself. The host resolved the repo, preset and directories; there is no
    // JSON document, path, hash or grant field anywhere in this surface.
    const task = peer.getByLabel('Task for every Peer')
    await task.fill(APPROVED_PROMPT)
    // The mode control really is on Peer, not merely rendering the panel: the pressed segment is
    // the one that decides where the task goes.
    await expect(dialog.getByRole('button', { name: /Peer Swarm/ })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await expect(dialog.locator('[data-new-workspace-launch-mode]')).toHaveAttribute(
      'data-new-workspace-launch-mode',
      'peer'
    )
    const pressed = dialog.locator('[data-new-workspace-launch-mode] button[aria-pressed="true"]')
    await expect(pressed).toHaveCount(1)
    await expect(pressed).toHaveText(/Peer Swarm/)
    await expect(pressed).toHaveClass(/bg-primary/)
    await expect(peer).toContainText('resolved by this execution host')
    await expect(peer.locator('input[aria-label="workingDir"]')).toHaveCount(0)
    await expect(peer).toContainText('E2E default')
    await evidence.capture(
      '01-scenario-compose-create.png',
      'Create screen: the task is edited as a task; the repo, preset, commit, grant and directories are host facts.'
    )

    // Screen D: the host matched no approved grant for this task text, so the review reports that
    // one missing piece (not a generic "no profile") and offers the request summary to copy.
    await task.fill(UNAPPROVED_PROMPT)
    const reviewButton = dialog.getByRole('button', { name: /Review Peer trial/ })
    await expect(reviewButton).toBeEnabled({ timeout: 30_000 })
    await reviewButton.click()
    const gaps = peer.locator('[data-peer-review-gaps]')
    await expect(gaps).toBeVisible({ timeout: 60_000 })
    await expect(gaps).toContainText('grant_missing')
    await expect(peer).toContainText('Copy request summary')
    await expect(peer).toContainText('no grant was minted')
    await evidence.capture(
      '02-scenario-blocked-authorization.png',
      'Authorization gap: the task text is not the objective of any approved grant; the draft is kept and a request summary can be copied.'
    )

    // The same draft, with the approved task text: the host resolves it and returns a review.
    await task.fill(APPROVED_PROMPT)
    await reviewButton.click()
    const review = peer.locator('[data-peer-review]')
    await expect(review).toBeVisible({ timeout: 60_000 })
    await expect(review).toContainText('Confirm and start 2 Peer(s)')
    await expect(review).toContainText('does not merge, deploy or approve')
    // The review names the commit the host fixed, not the ref the form holds.
    await expect(review).toContainText(fixture.headSha.slice(0, 12))
    await evidence.capture(
      '03-scenario-compose-review.png',
      'Review screen: the resolved commit, scaffold, counts, grants and deadline, with the directories behind a disclosure.'
    )

    // The deliberate second action: nothing started before this click.
    await review.getByRole('button', { name: /Confirm and start 2 Peer/ }).click()
    await expect(dialog).toBeHidden({ timeout: 120_000 })

    // Runs reopens the trial from the acceptance receipt the confirm recorded; the header's live
    // facts come from the bridge's projection of the stub journal.
    const panel = orcaPage.locator('[data-peer-trial-panel]')
    await expect(panel).toBeVisible({ timeout: 60_000 })
    await expect(panel).toHaveAttribute('data-peer-trial-tone', 'live', { timeout: 60_000 })
    await expect(panel).toContainText('scheduler running')
    await evidence.capture(
      '04-scenario-runs-trial.png',
      'Runs view after confirm: the trial the host accepted, projected live from the scheduler journal.'
    )
  } finally {
    const finished = await evidence
      .finish({
        slug: SLUG,
        issue: 168,
        command: COMMAND,
        notCaptured: notCaptured(evidence.recordingEnabled),
        note: 'D/I-level: real renderer, IPC, main process, orchestration database and pinned scheduler start; the scheduler itself is a stub and no Worker, Run, model turn or archive read-back happened.'
      })
      .catch(() => null)
    if (finished) {
      console.log(`evidence: ${finished.manifestPath}`)
    }
  }
})
