import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PEER_TRIAL_ARCHIVE_ROOT_FLAG,
  PEER_TRIAL_LAUNCH_MANIFEST_FILE,
  type PeerTrialSchedulerPolicy
} from '../../../../../../shared/peer-trial'
import { launchPeerScheduler } from './peer-supervisor'
import { fakeSupervisor, peerPlanFixture } from './peer-bridge.test-fixture'

/**
 * The versioned archive handoff (#168), decided by the pinned scheduler policy:
 *
 * - `inputSchema: 1` (or absent) keeps the frozen argv exactly as it was, so an old deployment is
 *   not broken by this change;
 * - `inputSchema: 2` adds `--archive-root` and a manifest pinned to this launch, this plan digest
 *   and this working directory, so the Runner can prove the root instead of trusting the
 *   environment.
 *
 * The Runner half (refusing a partial or disagreeing handoff) is pinned by
 * `swarm/tests/core/test_peer_runner_archive_handoff.py`; together the two tests are the "new and
 * old combinations" matrix.
 */

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function workspace(): { root: string; workingDir: string; archiveRoot: string; planPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'orca-peer-handoff-'))
  roots.push(root)
  const workingDir = join(root, 'work')
  const archiveRoot = join(root, 'archive')
  mkdirSync(join(workingDir, '.peer-trial'), { recursive: true })
  mkdirSync(archiveRoot, { recursive: true })
  // The supervisor only records the path in its argv; the plan's own content is the bridge's job,
  // so a fixture document is enough to test the handoff.
  const planPath = join(workingDir, '.peer-trial', 'plan.v1.json')
  writeFileSync(planPath, `${JSON.stringify(peerPlanFixture(), null, 2)}\n`, { mode: 0o600 })
  return { root, workingDir, archiveRoot, planPath }
}

function policy(inputSchema?: 1 | 2): PeerTrialSchedulerPolicy {
  return {
    schemaVersion: 1,
    peerTrialScheduler: {
      command: process.execPath,
      args: [],
      ...(inputSchema === undefined ? {} : { inputSchema })
    },
    controlPlane: { url: 'http://127.0.0.1:9', bearerFile: '/run/peer/bearer' }
  }
}

describe('scheduler archive handoff', () => {
  it('keeps the frozen argv for inputSchema 1 and writes no manifest', () => {
    const { workingDir, archiveRoot, planPath } = workspace()
    const start = launchPeerScheduler({
      launchId: 'peertrial_old001',
      workingDir,
      planPath,
      planSha256: 'a'.repeat(64),
      archiveRoot,
      policy: policy(),
      seams: fakeSupervisor().seams
    })
    expect(start.schedulerArgv).not.toContain(PEER_TRIAL_ARCHIVE_ROOT_FLAG)
    expect(existsSync(join(start.stateDir, PEER_TRIAL_LAUNCH_MANIFEST_FILE))).toBe(false)
  })

  it('appends the approved root and writes a manifest for inputSchema 2', () => {
    const { workingDir, archiveRoot, planPath } = workspace()
    const start = launchPeerScheduler({
      launchId: 'peertrial_new001',
      workingDir,
      planPath,
      planSha256: 'b'.repeat(64),
      archiveRoot,
      policy: policy(2),
      seams: fakeSupervisor().seams
    })
    const flagIndex = start.schedulerArgv.indexOf(PEER_TRIAL_ARCHIVE_ROOT_FLAG)
    expect(flagIndex).toBeGreaterThan(-1)
    expect(start.schedulerArgv[flagIndex + 1]).toBe(archiveRoot)
    const manifest = JSON.parse(
      readFileSync(join(start.stateDir, PEER_TRIAL_LAUNCH_MANIFEST_FILE), 'utf8')
    ) as Record<string, unknown>
    expect(manifest).toMatchObject({
      schemaVersion: 2,
      launchId: 'peertrial_new001',
      planSha256: 'b'.repeat(64),
      workingDir,
      archiveRoot
    })
    // The manifest is written before the process is spawned, so a crash cannot leave a scheduler
    // running against a handoff file that does not exist.
    expect(typeof manifest.createdAt).toBe('string')
  })
})
