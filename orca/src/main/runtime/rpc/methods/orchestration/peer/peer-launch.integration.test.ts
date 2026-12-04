/**
 * Native integration half of issue #147: a real orchestration database, the real RPC dispatcher and
 * a real supervised child process. It starts a scheduler, observes it, asks it to stop, waits for it
 * to leave, and proves a replay of the launch and of the stop applies nothing twice.
 *
 * The child is a stand-in for the D4 Runner — this issue does not implement Runner scheduling — but
 * it is a real OS process in its own process group, which is what the supervision contract is about.
 * Deterministic refusal coverage lives in `peer-methods.test.ts`.
 *
 * Linux only: the identity check reads `/proc/<pid>/stat`, and a host without procfs reports
 * `unknown` rather than pretending to know.
 */
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { OrcaRuntimeService } from '../../../../orca-runtime'
import { store } from '../../../../orca-runtime-test-fixtures.spec'
import { OrchestrationDb } from '../../../../orchestration/db'
import { RpcDispatcher } from '../../../dispatcher'
import { ORCHESTRATION_METHODS } from '../../../methods/orchestration'
import { orchestrationRequest, resultOf } from '../../../orchestration-session-caller-test-fixture'
import type {
  PeerTrialLaunchResult,
  PeerTrialStatusResult,
  PeerTrialStopResult
} from '../../../../../../shared/peer-trial'
import { peerTrialPlanSha256 } from '../../../../../../shared/peer-trial-plan-hash'
import { peerPlanFixture, sha256Text } from './peer-bridge.test-fixture'

const linuxIt = it.skipIf(process.platform !== 'linux')

/** The real Runner entry, for the case that must prove the refusal crosses the language boundary. */
const REPO_ROOT = fileURLToPath(new URL('../../../../../../../../', import.meta.url))
const PEER_RUNNER = join(REPO_ROOT, 'swarm', 'peer_runner.py')

function findPython(): string | null {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const candidate = join(dir, 'python3')
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      continue
    }
  }
  return null
}

const PYTHON = findPython()
/** Skipped, never silently passed, on a host that has no `python3` for the real Runner. */
const pythonIt = it.skipIf(process.platform !== 'linux' || PYTHON === null)

const SCHEDULER_SCRIPT = `
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const argv = process.argv.slice(2)
const stateDir = argv[argv.indexOf('--state-dir') + 1]
const launchId = argv[argv.indexOf('--launch-id') + 1]
writeFileSync(join(stateDir, 'ready.v1.json'), JSON.stringify({ launchId }))
process.on('SIGTERM', () => {
  writeFileSync(join(stateDir, 'stopped.v1.json'), JSON.stringify({ launchId }))
  process.exit(0)
})
setInterval(() => {}, 250)
`

/**
 * A stand-in for `peer_runner.py`'s fatal path: one JSON refusal on **stdout**, then exit. The
 * bridge used to discard that stream, so the log stayed 0 bytes and the exit read as a hang.
 */
const REFUSAL_SCRIPT = `
process.stdout.write(JSON.stringify({
  ok: false,
  error: 'peer_plan_invalid',
  details: { reason: 'integration_refusal' }
}) + '\\n')
process.exit(1)
`

type Harness = {
  db: OrchestrationDb
  dispatcher: RpcDispatcher
  root: string
  workingDir: string
  archiveDir: string
  stateDir: string
  request: Record<string, unknown>
}

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
})

function harness(script = SCHEDULER_SCRIPT, entry?: string[]): Harness {
  const root = mkdtempSync(join(tmpdir(), 'orca-peer-integration-'))
  const workingDir = join(root, 'work')
  const archiveDir = join(root, 'archive')
  mkdirSync(workingDir)
  mkdirSync(archiveDir)
  const schedulerPath = join(root, 'scheduler.js')
  writeFileSync(schedulerPath, script)
  const bearerFile = join(root, 'bearer')
  writeFileSync(bearerFile, 'integration-bearer', { mode: 0o600 })
  const policyPath = join(root, 'policy.json')
  // Why an override: the real Runner is a python entry, so the policy pins it the way a deployment
  // would; everything else about the launch stays the same.
  const scheduler = entry
    ? { command: entry[0]!, args: entry.slice(1) }
    : { command: process.execPath, args: [schedulerPath] }
  const policy = `${JSON.stringify({
    schemaVersion: 1,
    peerTrialScheduler: scheduler,
    controlPlane: { url: 'http://127.0.0.1:9', bearerFile }
  })}\n`
  writeFileSync(policyPath, policy)
  const plan = peerPlanFixture()
  const stateDir = join(workingDir, '.peer-trial')
  const db = new OrchestrationDb(join(root, 'orchestration.db'))
  const runtime = new OrcaRuntimeService(store)
  runtime.setOrchestrationDb(db)
  const dispatcher = new RpcDispatcher({ runtime, methods: ORCHESTRATION_METHODS })
  cleanups.push(() => {
    // Why: never leave a detached scheduler behind, even when an assertion failed first.
    for (const row of db.db
      .prepare("SELECT supervision_json FROM peer_trial_launches WHERE state = 'accepted'")
      .all() as { supervision_json: string | null }[]) {
      const supervision = row.supervision_json
        ? (JSON.parse(row.supervision_json) as { pid?: number })
        : {}
      if (supervision.pid) {
        try {
          process.kill(-supervision.pid, 'SIGKILL')
        } catch {
          // already gone
        }
      }
    }
    db.close()
  })
  return {
    db,
    dispatcher,
    root,
    workingDir,
    archiveDir,
    stateDir,
    request: {
      schemaVersion: 1,
      plan,
      planSha256: peerTrialPlanSha256(plan),
      workingDir,
      archiveDir,
      authorization: { refs: [{ path: policyPath, sha256: sha256Text(policy) }] },
      idempotencyKey: 'idem-integration-0001'
    }
  }
}

async function waitFor<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 5_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (done(value) || Date.now() > deadline) {
      return value
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

describe('supervised peer trial launch (native)', () => {
  linuxIt(
    'starts, observes, stops and reconciles one launch',
    async () => {
      const h = harness()
      const launched = resultOf(
        await h.dispatcher.dispatch(orchestrationRequest('orchestration.peerLaunch', h.request))
      ) as unknown as PeerTrialLaunchResult
      expect(launched.state).toBe('accepted')
      expect(launched.effectsApplied).toBe(true)

      const statusCall = () =>
        h.dispatcher
          .dispatch(
            orchestrationRequest('orchestration.peerStatus', {
              schemaVersion: 1,
              launchId: launched.launchId
            })
          )
          .then((response) => resultOf(response) as unknown as PeerTrialStatusResult)

      const running = await waitFor(
        statusCall,
        (value) => value.projection.scheduler.state === 'running'
      )
      expect(running.projection.scheduler.state).toBe('running')
      expect(running.state).toBe('unknown')
      expect(running.gaps.map((gap) => gap.code)).toContain('runner_journal_unavailable')

      const stopped = resultOf(
        await h.dispatcher.dispatch(
          orchestrationRequest('orchestration.peerStop', {
            schemaVersion: 1,
            launchId: launched.launchId,
            reason: 'trial finished',
            idempotencyKey: 'idem-integration-stop-1'
          })
        )
      ) as unknown as PeerTrialStopResult
      expect(stopped).toMatchObject({ state: 'stop_requested', delivery: 'sent', replayed: false })

      const exited = await waitFor(
        statusCall,
        (value) => value.projection.scheduler.state === 'exited'
      )
      expect(exited.projection.scheduler.state).toBe('exited')
      expect(exited.projection.stop.state).toBe('requested')
      expect(exited.state).toBe('unknown')
      expect(exited.gaps.map((gap) => gap.code)).toEqual(
        expect.arrayContaining(['scheduler_not_running', 'quiescence_unproven'])
      )

      const replayLaunch = resultOf(
        await h.dispatcher.dispatch(orchestrationRequest('orchestration.peerLaunch', h.request))
      ) as unknown as PeerTrialLaunchResult
      expect(replayLaunch.launchId).toBe(launched.launchId)
      expect(replayLaunch.effectsApplied).toBe(false)

      const replayStop = resultOf(
        await h.dispatcher.dispatch(
          orchestrationRequest('orchestration.peerStop', {
            schemaVersion: 1,
            launchId: launched.launchId,
            reason: 'trial finished',
            idempotencyKey: 'idem-integration-stop-1'
          })
        )
      ) as unknown as PeerTrialStopResult
      expect(replayStop.replayed).toBe(true)
      expect(replayStop.acceptedAt).toBe(stopped.acceptedAt)
    },
    30_000
  )

  linuxIt(
    'keeps the refusal a failing scheduler printed on stdout',
    async () => {
      const h = harness(REFUSAL_SCRIPT)
      const launched = resultOf(
        await h.dispatcher.dispatch(orchestrationRequest('orchestration.peerLaunch', h.request))
      ) as unknown as PeerTrialLaunchResult
      expect(launched.state).toBe('accepted')

      const status = await waitFor(
        () =>
          h.dispatcher
            .dispatch(
              orchestrationRequest('orchestration.peerStatus', {
                schemaVersion: 1,
                launchId: launched.launchId
              })
            )
            .then((response) => resultOf(response) as unknown as PeerTrialStatusResult),
        (value) => value.gaps.some((gap) => gap.code === 'scheduler_refused')
      )
      expect(status.gaps.map((gap) => gap.code)).toContain('scheduler_refused')
      const refusal = status.gaps.find((gap) => gap.code === 'scheduler_refused')
      expect(refusal?.detail).toContain('peer_plan_invalid')
      expect(refusal?.detail).toContain('integration_refusal')
      // The log is the evidence behind that gap, so it must be readable, not 0 bytes.
      const log = readFileSync(join(h.stateDir, 'scheduler.log'), 'utf8')
      expect(log).toContain('integration_refusal')
      expect(status.state).toBe('unknown')
    },
    30_000
  )

  pythonIt(
    'reports the usage refusal the real Runner entry prints without echoing its argument',
    async () => {
      expect(existsSync(PEER_RUNNER)).toBe(true)
      // An argument vector the deployment policy gets wrong, carrying a value that must not travel:
      // argparse would have exited 2 with plain stderr text quoting it verbatim.
      const h = harness(SCHEDULER_SCRIPT, [
        PYTHON!,
        PEER_RUNNER,
        '--api-key',
        'FAKE_DIAGNOSTIC_SECRET'
      ])
      const launched = resultOf(
        await h.dispatcher.dispatch(orchestrationRequest('orchestration.peerLaunch', h.request))
      ) as unknown as PeerTrialLaunchResult
      expect(launched.state).toBe('accepted')

      const status = await waitFor(
        () =>
          h.dispatcher
            .dispatch(
              orchestrationRequest('orchestration.peerStatus', {
                schemaVersion: 1,
                launchId: launched.launchId
              })
            )
            .then((response) => resultOf(response) as unknown as PeerTrialStatusResult),
        (value) => value.gaps.some((gap) => gap.code === 'scheduler_refused')
      )
      const refusal = status.gaps.find((gap) => gap.code === 'scheduler_refused')
      expect(refusal?.detail).toContain('peer_argv_invalid')
      // The enumerated reason crosses over; the offending argument vector does not.
      expect(refusal?.detail).toContain('reason=unexpected_argument')
      expect(JSON.stringify(status)).not.toContain('FAKE_DIAGNOSTIC_SECRET')
      expect(JSON.stringify(status)).not.toContain('--api-key')
      expect(status.state).toBe('unknown')
      // Why the journal gap is still reported: an argv refusal happens before any effect, so the
      // trial stays unknown — the refusal explains the exit, it does not stand in for a state.
      expect(status.gaps.map((gap) => gap.code)).toContain('runner_journal_unavailable')

      // The local log is the other half of the boundary: both streams carried the same structured
      // line, and that line still quotes what the parser saw, which is what an operator needs when
      // the RPC response deliberately does not.
      const lines = readFileSync(join(h.stateDir, 'scheduler.log'), 'utf8')
        .split('\n')
        .filter((line) => line.trim().length > 0)
      expect(lines).toHaveLength(2)
      expect(lines[1]).toBe(lines[0])
      const logged = JSON.parse(lines[0]!) as Record<string, unknown>
      expect(logged).toMatchObject({
        ok: false,
        error: 'peer_argv_invalid',
        details: { reason: 'unexpected_argument' }
      })
      expect(String(logged.diagnostic)).toContain('FAKE_DIAGNOSTIC_SECRET')
    },
    30_000
  )

  linuxIt(
    'refuses a stop for a launch whose scheduler already exited',
    async () => {
      const h = harness()
      const launched = resultOf(
        await h.dispatcher.dispatch(orchestrationRequest('orchestration.peerLaunch', h.request))
      ) as unknown as PeerTrialLaunchResult
      const row = h.db.db
        .prepare('SELECT supervision_json FROM peer_trial_launches WHERE launch_id = ?')
        .get(launched.launchId) as { supervision_json: string }
      const { pid } = JSON.parse(row.supervision_json) as { pid: number }
      process.kill(-pid, 'SIGKILL')
      const status = await waitFor(
        () =>
          h.dispatcher
            .dispatch(
              orchestrationRequest('orchestration.peerStatus', {
                schemaVersion: 1,
                launchId: launched.launchId
              })
            )
            .then((response) => resultOf(response) as unknown as PeerTrialStatusResult),
        (value) => value.projection.scheduler.state === 'exited'
      )
      expect(status.projection.scheduler.state).toBe('exited')

      const failure = await h.dispatcher.dispatch(
        orchestrationRequest('orchestration.peerStop', {
          schemaVersion: 1,
          launchId: launched.launchId,
          reason: 'trial finished',
          idempotencyKey: 'idem-integration-stop-2'
        })
      )
      expect(failure).toMatchObject({ ok: false, error: { code: 'peer_stop_unavailable' } })
    },
    30_000
  )
})
