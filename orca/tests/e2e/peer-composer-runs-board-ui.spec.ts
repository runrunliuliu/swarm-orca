import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { ElectronApplication, Locator, Page } from '@stablyai/playwright-test'
import { expect, test } from './helpers/orca-app'
import { startScenarioEvidence } from './helpers/evidence-capture'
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
 *
 * Evidence uses the repository's B lane (`helpers/evidence-capture.ts`): the test opens
 * `startScenarioEvidence` before touching the app and closes it with `finish`, which writes
 * `pr-evidence/<slug>/manifest.json` with every image hashed. Run it as lane B (see
 * `swarm/docs/testing/e2e-evidence.md`):
 *
 *   DISPLAY=:97 SKIP_BUILD=1 ORCA_CAPTURE_EVIDENCE=1 ORCA_E2E_EVIDENCE_RECORDING=1 \
 *     node node_modules/playwright/cli.js test --config tests/playwright.config.ts \
 *     --project electron-headless --workers=1 tests/e2e/peer-composer-runs-board-ui.spec.ts
 *
 * Without `ORCA_CAPTURE_EVIDENCE` the spec is an ordinary A-lane test that leaves no files behind.
 */
const STUB_SCHEDULER = `#!/bin/sh
# Minimal stand-in for swarm/peer_runner.py: report the states the bridge projects, write the two
# observation projections the Overview reads, then wait for the supervisor's SIGTERM and record
# quiescence before exiting. The projections are STUB fixtures: the real Runner computes them from
# controller slot logs, live git diffs and the evaluator's own records (D7, #142).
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
# printf terminates the record itself: one real newline per state, so each record is its own journal
# line. A literal backslash-n would put them all on one line and leave the bridge reporting "unknown"
# for a trial that is running; the string escape below must stay doubled to reach sh as backslash-n.
write_state() {
  printf '{"schemaVersion":1,"state":"%s","event":"%s","observedAt":"%s"}\\n' "$1" "\${2:-recorded}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$journal"
}
write_projections() {
  cat > "$state_dir/members.v1.json" <<'JSON'
{"schemaVersion":1,"kind":"peer_trial_members","trialId":"e2e-team2-w2","planSha256":"e2e-stub","observedAt":"2026-01-01T00:05:00.000Z","members":[{"memberId":"peer-1","group":"team","order":0,"slotId":"slot-00","runId":"run_legacy_local","dispatchId":null,"dispatchState":null,"controllerTerminal":"term-controller-1","controllerPhase":"running","worktree":"/srv/stub/worktrees/peer-1","worktreeSelector":"path:/srv/stub/worktrees/peer-1","head":null,"diffSha256":null,"diff":{"source":"git","observedAt":"2026-01-01T00:05:00.000Z","filesChanged":2,"trackedFiles":2,"untrackedFiles":0,"insertions":18,"deletions":4,"binaryFiles":0,"files":[{"path":"eplb/custom_eplb.py","insertions":14,"deletions":4},{"path":"eplb/helpers.py","insertions":4,"deletions":0}],"truncated":false},"usage":{"final":false,"coverage":"unknown","state":"unavailable","tokens":null,"source":"worker_usage_preserve","observedAt":null,"gaps":["usage_source_unavailable"]},"release":null,"gaps":[]},{"memberId":"peer-2","group":"team","order":1,"slotId":"slot-00","runId":"run_legacy_local","dispatchId":null,"dispatchState":null,"controllerTerminal":"term-controller-1","controllerPhase":"running","worktree":"/srv/stub/worktrees/peer-2","worktreeSelector":"path:/srv/stub/worktrees/peer-2","head":null,"diffSha256":null,"diff":{"source":"git","observedAt":"2026-01-01T00:05:00.000Z","filesChanged":1,"trackedFiles":1,"untrackedFiles":0,"insertions":5,"deletions":9,"binaryFiles":0,"files":[{"path":"eplb/custom_eplb.py","insertions":5,"deletions":9}],"truncated":false},"usage":null,"release":null,"gaps":[{"code":"worker_stop_unproven","memberId":"peer-2"}]}],"gaps":[]}
JSON
  cat > "$state_dir/evaluation.v1.json" <<'JSON'
{"schemaVersion":1,"kind":"peer_trial_evaluation","trialId":"e2e-team2-w2","planSha256":"e2e-stub","observedAt":"2026-01-01T00:06:00.000Z","adapter":{"adapter":"mls-bench","version":1,"configSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"rule":{"direction":"minimize","tieBreak":["earliestAccepted","candidateSha256"]},"submissions":[{"submissionId":"sub-e2e-1","memberId":"peer-1","requestId":"req-e2e-1","state":"finished","acceptedAt":"2026-01-01T00:02:00.000Z","finishedAt":"2026-01-01T00:03:00.000Z","outcome":"valid","score":2.4,"reason":null,"candidateSha256":"1111111111111111111111111111111111111111111111111111111111111111","eligible":true,"late":false},{"submissionId":"sub-e2e-2","memberId":"peer-2","requestId":"req-e2e-2","state":"finished","acceptedAt":"2026-01-01T00:03:00.000Z","finishedAt":"2026-01-01T00:04:00.000Z","outcome":"valid","score":2.1,"reason":null,"candidateSha256":"2222222222222222222222222222222222222222222222222222222222222222","eligible":true,"late":false},{"submissionId":"sub-e2e-3","memberId":"peer-1","requestId":"req-e2e-3","state":"finished","acceptedAt":"2026-01-01T00:05:00.000Z","finishedAt":"2026-01-01T00:06:00.000Z","outcome":"valid","score":1.8,"reason":null,"candidateSha256":"3333333333333333333333333333333333333333333333333333333333333333","eligible":true,"late":false},{"submissionId":"sub-e2e-4","memberId":"peer-2","requestId":"req-e2e-4","state":"finished","acceptedAt":"2026-01-01T00:06:30.000Z","finishedAt":"2026-01-01T00:07:00.000Z","outcome":"valid","score":1.2,"reason":null,"candidateSha256":"4444444444444444444444444444444444444444444444444444444444444444","eligible":false,"late":true}],"counts":{"submissions":4,"finished":4,"eligible":3},"best":{"submissionId":"sub-e2e-3","memberId":"peer-1","score":1.8,"source":"declared_rule"},"perMember":[{"memberId":"peer-1","submissionId":"sub-e2e-3","score":1.8,"acceptedAt":"2026-01-01T00:05:00.000Z","finishedAt":"2026-01-01T00:06:00.000Z"},{"memberId":"peer-2","submissionId":"sub-e2e-2","score":2.1,"acceptedAt":"2026-01-01T00:03:00.000Z","finishedAt":"2026-01-01T00:04:00.000Z"}],"selection":null,"hidden":{"recorded":false},"gaps":[]}
JSON
}
write_state prepared trial_prepared
write_projections
write_state running provisioned
trap 'write_state quiescent trial_stopping; exit 0' TERM INT
while :; do
  sleep 1
done
`

const SLUG = 'issue-141-peer-composer-runs-board-ui'

const COMMAND =
  'DISPLAY=:97 SKIP_BUILD=1 ORCA_CAPTURE_EVIDENCE=1 ORCA_E2E_EVIDENCE_RECORDING=1 ' +
  'node node_modules/playwright/cli.js test --config tests/playwright.config.ts ' +
  '--project electron-headless --workers=1 tests/e2e/peer-composer-runs-board-ui.spec.ts'

/** What this stub-backed scenario does not observe, so the manifest does not imply more. */
function notCaptured(recordingEnabled: boolean): string[] {
  const gaps = [
    'The scheduler is a /bin/sh stub, not the Python Runner: no Worker, no Run, no model turn, no controller terminal and no spend are exercised, so the trial header reports counts rather than Run ids.',
    'The Board has no content: no Worker posts, so the only Board state shown is the legacy inspect-only Run reporting `board_disabled` ("no shared Board").',
    'Clip pacing is a sampling request, not a frame rate: a forced-paint capture can take most of a second while the renderer is busy, so the clip shows the states in order, not continuous motion.',
    'No real-time X11 grab was taken; the clip comes from BrowserWindow.capturePage() inside the app.',
    'Typed text is visible in the stills and the clip: they are local evidence and were not redacted.',
    'The member and evaluation projections in this run are written by the stub scheduler. The real Runner computes members.v1.json from controller slot logs plus live git diffs, and evaluation.v1.json from an evaluator it actually holds; no evaluator service ran here, so the scores are fixtures.'
  ]
  if (!recordingEnabled) {
    gaps.push(
      'No clip: this run set ORCA_CAPTURE_EVIDENCE but not ORCA_E2E_EVIDENCE_RECORDING, so only stills were captured — an unobserved span, not a recording failure.'
    )
  }
  return gaps
}

type Fixture = {
  root: string
  policyPath: string
  headSha: string
  grantId: string
  cleanup: () => void
}

/** The task text the approved grant is for: compose matches grants by this hash, never by a path. */
const APPROVED_PROMPT = 'E2E stub trial: no model call.'

/**
 * The preset the host policy approves: two peers, so the second deliberate action reads
 * `Confirm and start 2 Peer(s)`, and a declared evaluator, so the Overview's evaluation section is
 * reachable. Every number here is the policy's, not the spec's.
 */
const PRESET = {
  presetId: 'e2e-default',
  label: 'E2E default',
  runtime: { cli: 'orca', agent: 'trae', model: 'gpt-5.6-sol' },
  peers: { max: 2, suggested: 2 },
  boardSuggested: true,
  durationMinutes: { suggested: 30, max: 120 },
  limits: {
    controllerLimit: 2,
    launchSkewMs: 0,
    startupTimeoutMs: 30_000,
    stopGraceMs: 10_000,
    evaluatorDrainMs: 0
  },
  budget: { maxSubmissions: 2, maxCostUnits: null },
  // Declared so the Overview's evaluation section is reachable; the projection is the stub's.
  evaluator: { adapter: 'mls-bench', version: 1, configSha256: 'a'.repeat(64) },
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

/**
 * A host-shaped fixture (#168/#185): one approved repo (a real git repo, because the review resolves
 * the base ref to a full commit), a persistent archive root, a pinned scheduler policy that speaks
 * `inputSchema: 2`, and one approved grant whose objective is the task text this spec types.
 *
 * The scheduler is the same `--state-dir` stub as before: it writes the journal states the Runs
 * header projects plus the two Overview projection files, so nothing about the observation surface
 * is stubbed beyond the Runner itself.
 */
function buildFixture(): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-peer-'))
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
      repos: [{ repoId: 'e2e-repo', repoPath, workspaceRoot, scaffoldSha: headSha }],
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
 * app does not have, and compose is explicitly not allowed to mint. The row this writes is what
 * `start-grant-mint` stores, so compose still matches it by objective hash and still refuses an
 * absent, revoked or already-bound grant; nothing about the path under test is stubbed by this row.
 */
async function seedApprovedGrant(
  app: ElectronApplication,
  grantId: string,
  objectiveText: string,
  repoId: string
): Promise<void> {
  const userData = await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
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

/**
 * #202: the Overview lays itself out against the detail pane's width, not the window's. These are
 * measured boxes from the real renderer — jsdom has no layout, so a class assertion would not prove
 * that the activity rail moved below the members instead of painting on top of them.
 */
async function resizeWindowWidth(app: ElectronApplication, width: number): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, next) => {
      const window = BrowserWindow.getAllWindows()[0]
      if (!window) {
        throw new Error('No Electron window')
      }
      // Window minimums otherwise mask the narrow-pane state on some runners.
      window.setMinimumSize(0, 0)
      window.setSize(Math.round(next), 900)
    },
    width
  )
}

/** Resize until the Overview's own box is about `target` CSS px wide; returns what was measured. */
async function fitDetailPane(
  app: ElectronApplication,
  page: Page,
  target: number
): Promise<number> {
  const overview = page.locator('[data-peer-overview]')
  const measured = (): Promise<number> =>
    overview.evaluate((node) => Math.round(node.getBoundingClientRect().width))
  let width = await measured()
  for (let attempt = 0; attempt < 8 && Math.abs(width - target) > 40; attempt += 1) {
    const innerWidth: number = await page.evaluate(() => window.innerWidth)
    await resizeWindowWidth(app, Math.min(1900, Math.max(720, innerWidth + (target - width))))
    await expect.poll(measured, { timeout: 10_000 }).toBeGreaterThan(0)
    width = await measured()
  }
  return width
}

async function measuredBox(
  locator: Locator
): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await locator.boundingBox()
  if (!box) {
    throw new Error('element has no box')
  }
  return box
}

/** Every cell keeps its content inside itself: no value painting over the neighbouring column. */
async function countCellsOverflowing(page: Page): Promise<number> {
  return page
    .locator('[data-peer-trial-panel] dl > div')
    .evaluateAll((cells) => cells.filter((cell) => cell.scrollWidth > cell.clientWidth + 1).length)
}

test('Peer composer launches a supervised trial, observes it, and stops it for real', async ({
  electronApp,
  orcaPage
}) => {
  test.skip(process.platform === 'win32', 'the stub scheduler is a /bin/sh script')
  test.setTimeout(240_000)
  const evidence = await startScenarioEvidence({
    page: orcaPage,
    electronApp,
    slug: SLUG
  })

  try {
    await waitForSessionReady(orcaPage)
    await waitForActiveWorktree(orcaPage)
    await seedApprovedGrant(electronApp, fixture.grantId, APPROVED_PROMPT, 'e2e-repo')

    await openSidebarWorkspaceComposer(orcaPage)
    // Why not the dialog's accessible name: it follows the primary action, and in Peer mode that is
    // `Review Peer trial`. The mode block is the stable hook.
    const dialog = orcaPage.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await dialog.getByPlaceholder(/Type a name/i).fill(`peer-e2e-${Date.now()}`)
    await dialog.getByRole('button', { name: /Peer Swarm/ }).click()
    await expect(dialog.locator('[data-new-workspace-peer]')).toBeVisible()

    // The resolved trial is shown before anything starts. The single-line
    // `[data-peer-trial-summary]` this used to assert went away with the legacy launch profile
    // (#168), so assert the current form's own facts through the mode block that is still stable.
    const peerSection = dialog.locator('[data-new-workspace-peer]')
    await expect(peerSection.getByLabel('Task for every Peer')).toBeVisible()
    await expect(peerSection.getByLabel('Peers', { exact: true })).toHaveValue('2')
    await expect(peerSection.getByRole('checkbox')).toBeChecked()
    await expect(peerSection).toContainText('resolved by this execution host')

    // The task itself is the only thing a human types; repo, preset, commit, grant and directories
    // are host facts that compose resolves and the review shows back.
    await peerSection.getByLabel('Task for every Peer').fill(APPROVED_PROMPT)

    // Two deliberate actions: review, then confirm.
    const review = dialog.getByRole('button', { name: /Review Peer trial/ })
    await expect(review).toBeEnabled({ timeout: 30_000 })
    await evidence.capture(
      '01-scenario-composer-peer-mode.png',
      'Composer in Peer mode: the task is edited as a task; the host resolves everything else.'
    )
    await review.click()
    const confirm = peerSection.locator('[data-peer-review]')
    await expect(confirm).toBeVisible({ timeout: 60_000 })
    await expect(confirm).toContainText('Confirm and start 2 Peer(s)')
    await evidence.capture(
      '02-scenario-peer-launch-confirm.png',
      'The deliberate second action: the host review of the accepted trial.'
    )
    await confirm.getByRole('button', { name: /Confirm and start 2 Peer/ }).click()

    // The composer closes and the Runs view opens on the accepted launch.
    await expect(dialog).toBeHidden({ timeout: 60_000 })
    const panel = orcaPage.locator('[data-peer-trial-panel]')
    await expect(panel).toBeVisible({ timeout: 60_000 })
    // The trial id is the host's (`peer-<group><n>-w<n>-<hash>`); the old `e2e-` prefix came from
    // the legacy launch profile, which no longer exists.
    await expect(panel).toContainText(/peer-team2-w2/)

    // Observation comes from the bridge's projection of the stub's journal, not from the UI.
    await expect(panel).toHaveAttribute('data-peer-trial-tone', 'live', { timeout: 60_000 })
    await expect(panel).toContainText('journal runner_journal')
    await expect(panel).toContainText('scheduler running')
    await evidence.capture(
      '03-scenario-runs-trial-panel.png',
      'Runs view: the trial header projected from the journal, tone live.'
    )

    // The full Overview (D7): member cards with their own diff/usage facts, the bounded activity
    // rail, and the evaluation section the declared evaluator makes reachable. Everything below is
    // read from the projection files the stub wrote at `running`; nothing is parsed from a terminal.
    const overview = orcaPage.locator('[data-peer-overview]')
    await expect(overview).toContainText('Peer workers (2)', { timeout: 60_000 })
    await expect(orcaPage.locator('[data-peer-member="peer-1"]')).toContainText(
      '2 files · +18 · −4'
    )
    await expect(orcaPage.locator('[data-peer-member="peer-1"]')).toContainText(
      'tokens not reported · coverage unknown'
    )
    // A Worker whose stop was not proven says so, instead of rendering as exited.
    await expect(orcaPage.locator('[data-peer-member="peer-2"]')).toContainText(
      'may still be alive'
    )
    await expect(orcaPage.locator('[data-peer-activity-seq]').first()).toBeVisible()
    const evaluation = orcaPage.locator('[data-peer-evaluation]')
    await expect(evaluation).toContainText('Best candidate')
    await expect(orcaPage.locator('[data-peer-evaluation-best]')).toContainText('sub-e2e-3')
    await expect(orcaPage.locator('[data-peer-score-plot] svg')).toBeVisible()
    // The late result stays visible as ineligible: it is not silently dropped.
    await expect(orcaPage.locator('[data-peer-submission="sub-e2e-4"]')).toContainText(
      'after cutoff'
    )
    await evidence.capture(
      '05-scenario-overview.png',
      'Overview: worker cards from the member projection, the Runner-journal activity rail, and the evaluator records with the declared rule and a public score series.'
    )

    // #202: the same Overview in a detail pane narrower than `lg`. Members and the activity rail
    // have to stack, the member cards have to keep a real width, the counts have to stay inside
    // their own cells, and the trial control has to stay hit-testable.
    const startingBounds = await electronApp.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      return window ? window.getBounds() : null
    })
    // #204: the master-detail switch makes the pane width non-monotonic in the window width, so
    // `fitDetailPane`'s target-seeking loop can settle above the `34rem` threshold and then assert
    // the stacked arrangement. Fix the window width and assert the precondition instead.
    const NARROW_WINDOW = 1000
    const measurePane = (): Promise<number> =>
      overview.evaluate((node) => Math.round(node.getBoundingClientRect().width))
    await resizeWindowWidth(electronApp, NARROW_WINDOW)
    await expect
      .poll(() => orcaPage.evaluate(() => window.innerWidth), { timeout: 10_000 })
      .toBe(NARROW_WINDOW)
    // A pane below 46rem is master-detail; reopen the trial detail before measuring it.
    if (!(await orcaPage.locator('[data-runs-detail-pane]').isVisible())) {
      await orcaPage.locator('[data-peer-trial-entry]').first().click()
    }
    await expect.poll(measurePane, { timeout: 10_000 }).toBeLessThan(544)
    const narrowWidth = await measurePane()
    expect(narrowWidth).toBeLessThan(544)
    await orcaPage.locator('[data-peer-member="peer-1"]').scrollIntoViewIfNeeded()
    const narrowCard = await measuredBox(orcaPage.locator('[data-peer-member="peer-1"]'))
    const narrowSecondCard = await measuredBox(orcaPage.locator('[data-peer-member="peer-2"]'))
    const narrowRail = await measuredBox(orcaPage.locator('[data-peer-activity-rail]'))
    const narrowWorkersHeading = await measuredBox(overview.locator('h3').first())
    const narrowActivityHeading = await measuredBox(
      orcaPage.locator('[data-peer-activity-rail] h3')
    )
    // The reported bug was a zero-width first track: the card kept its border and shrank to nothing.
    expect(narrowCard.width).toBeGreaterThan(150)
    // One card per row at this width, so the activity rail moves under the members instead of over.
    expect(narrowSecondCard.y).toBeGreaterThan(narrowCard.y + narrowCard.height - 2)
    expect(narrowRail.y).toBeGreaterThanOrEqual(narrowCard.y + narrowCard.height)
    expect(narrowActivityHeading.y).toBeGreaterThan(
      narrowWorkersHeading.y + narrowWorkersHeading.height
    )
    expect(await countCellsOverflowing(orcaPage)).toBe(0)
    const stopButton = orcaPage.locator('[data-peer-trial-stop="request"]')
    await stopButton.scrollIntoViewIfNeeded()
    const stopBox = await measuredBox(stopButton)
    expect(stopBox.width).toBeGreaterThan(40)
    const hitStop = await orcaPage.evaluate(
      ({ x, y }) =>
        document
          .elementFromPoint(x, y)
          ?.closest('[data-peer-trial-stop]')
          ?.getAttribute('data-peer-trial-stop') ?? null,
      { x: stopBox.x + stopBox.width / 2, y: stopBox.y + stopBox.height / 2 }
    )
    expect(hitStop).toBe('request')
    await evidence.capture(
      '06-narrow-overview.png',
      'Overview in a ~300px detail pane: members and activity stack, cards keep a real width, counts stay in their cells.'
    )

    // Wide again: the two regions sit side by side and the member cards pair up, driven by their
    // own containers rather than by the window.
    const wideWidth = await fitDetailPane(electronApp, orcaPage, 900)
    const wideCard = await measuredBox(orcaPage.locator('[data-peer-member="peer-1"]'))
    const wideSecondCard = await measuredBox(orcaPage.locator('[data-peer-member="peer-2"]'))
    const wideRail = await measuredBox(orcaPage.locator('[data-peer-activity-rail]'))
    expect(wideWidth).toBeGreaterThan(narrowWidth)
    expect(wideRail.x).toBeGreaterThanOrEqual(wideCard.x + wideCard.width)
    expect(wideRail.y).toBeLessThan(wideCard.y + wideCard.height)
    expect(Math.abs(wideSecondCard.y - wideCard.y)).toBeLessThan(2)
    expect(wideSecondCard.x).toBeGreaterThan(wideCard.x + wideCard.width - 2)
    expect(await countCellsOverflowing(orcaPage)).toBe(0)
    await evidence.capture(
      '07-wide-overview.png',
      'Overview in a ~900px detail pane: members and activity side by side, member cards two-up.'
    )
    if (startingBounds) {
      await resizeWindowWidth(electronApp, startingBounds.width)
    }

    // The catalogue is the host's own Runs, not a filtered view of this trial: the trial reports
    // counts, not Run ids, and this stub schedules none. The database's legacy inspect-only Run is
    // what a fresh profile actually holds, so assert that instead of inventing an empty host.
    // #204: the rail is a segmented switch; the Run catalogue is the second tab.
    await orcaPage.getByRole('tab', { name: /^Runs/ }).click()
    const catalogue = orcaPage.locator('[data-runs-catalogue]')
    const legacyRun = catalogue.locator('[data-runs-run="run_legacy_local"]')
    await expect(legacyRun).toBeVisible()
    await expect(panel).toHaveCount(0)

    // Reading that Run's Board is the observer path: a Run without Board configuration is
    // `board_disabled`, which the panel must show as "no Board", never as an empty Board.
    await legacyRun.click()
    await orcaPage.getByRole('tab', { name: 'Board' }).click()
    await expect(orcaPage.locator('[data-run-board-panel]')).toContainText('no shared Board')
    await evidence.capture(
      '04-scenario-board-not-configured.png',
      'Board tab for the legacy Run: `board_disabled` is shown as "no shared Board", not an empty Board.'
    )

    // Stop belongs to the trial authority. Select the trial explicitly to open it in narrow panes.
    await orcaPage.getByRole('tab', { name: /^Peer Trials/ }).click()
    await orcaPage.locator('[data-peer-trial-entry]').first().click()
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

    await evidence.finish({
      slug: SLUG,
      issue: 141,
      command: COMMAND,
      notCaptured: notCaptured(evidence.recordingEnabled),
      note: 'Stub scheduler only: the wiring is real, but no Worker, Run, model turn or spend is exercised.'
    })
  } catch (error) {
    await evidence.abort()
    throw error
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})
