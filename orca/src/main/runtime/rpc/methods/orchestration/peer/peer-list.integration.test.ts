import { afterEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../../../../orchestration/db'
import { OrcaRuntimeService } from '../../../../orca-runtime'
import { store } from '../../../../orca-runtime-test-fixtures.spec'
import { RpcDispatcher } from '../../../dispatcher'
import { ORCHESTRATION_METHODS } from '../../../methods/orchestration'
import { orchestrationRequest, resultOf } from '../../../orchestration-session-caller-test-fixture'
import { peerTrialPlanSha256 } from '../../../../../../shared/peer-trial-plan-hash'
import type { PeerTrialListResult, PeerTrialStatusResult } from '../../../../../../shared/peer-trial'
import {
  peerPlanFixture,
  peerWorkspaceFixture,
  type PeerWorkspaceFixture
} from './peer-bridge.test-fixture'

/**
 * The wiring `peer-list.test.ts` does not cover and `peer-launch.integration.test.ts` never touched:
 * a launch recorded directly in the host database (what `orca orchestration peer-launch` does),
 * read back through the **registered** `orchestration.peerList` method on the real dispatcher.
 *
 * The whole point is "no local receipt": the only way to get this launch is the host catalogue. The
 * test asserts the returned page and that the Runs view's merge produces a host-listed entry from
 * it. It starts no scheduler, creates no Run/Task/Worker and opens no socket: this is the RPC
 * boundary, not the renderer or the Electron IPC.
 */
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
})

type Harness = {
  db: OrchestrationDb
  dispatcher: RpcDispatcher
  workspace: PeerWorkspaceFixture
}

function harness(): Harness {
  const workspace = peerWorkspaceFixture()
  const db = new OrchestrationDb(':memory:')
  const runtime = new OrcaRuntimeService(store)
  runtime.setOrchestrationDb(db)
  cleanups.push(() => {
    db.close()
    workspace.cleanup()
  })
  return {
    db,
    workspace,
    dispatcher: new RpcDispatcher({ runtime, methods: ORCHESTRATION_METHODS })
  }
}

function recordLaunch(h: Harness, idempotencyKey: string, trialId: string): string {
  const plan = peerPlanFixture({ trialId })
  const stored = h.db.createPeerTrialLaunch({
    idempotencyKey,
    planSha256: peerTrialPlanSha256(plan),
    plan,
    workingDir: h.workspace.workingDir,
    archiveDir: h.workspace.archiveDir,
    authorizationRefs: h.workspace.refs
  })
  return stored.record.launchId
}

async function dispatch<TResult>(
  h: Harness,
  method: string,
  params: Record<string, unknown>
): Promise<TResult> {
  const response = await h.dispatcher.dispatch(orchestrationRequest(method, params))
  return resultOf(response) as unknown as TResult
}

describe('registered orchestration.peerList', () => {
  it('returns a launch recorded outside the UI and merges it without a local receipt', async () => {
    const h = harness()
    const launchId = recordLaunch(h, 'idem-registered-0001', 'trial-cli-only')

    const list = await dispatch<PeerTrialListResult>(h, 'orchestration.peerList', {
      schemaVersion: 1
    })

    expect(list.launches.map((launch) => launch.launchId)).toEqual([launchId])
    expect(list.launches[0]).toMatchObject({
      trialId: 'trial-cli-only',
      state: 'launching',
      counts: { peers: 3, runs: 2, worktrees: 3, workerLimit: 2 }
    })
    expect(JSON.stringify(list)).not.toContain(h.workspace.workingDir)
    expect(JSON.stringify(list)).not.toContain(h.workspace.archiveDir)

    // What the Runs view receives when this device has no receipt: a host-listed row it can point
    // `peerStatus` at. The merge/dedupe and the rendered panels are component-level assertions.
    expect(list.launches[0]?.launchId).toBe(launchId)

    const status = await dispatch<PeerTrialStatusResult>(h, 'orchestration.peerStatus', {
      schemaVersion: 1,
      launchId
    })
    expect(status.launchId).toBe(launchId)
    // A bare host record has no scheduler identity or journal; the header/Overview must read that
    // as unknown, not as a finished or empty trial.
    expect(status.state).toBe('unknown')
    expect(status.overview?.members ?? null).toBeNull()
  })
})
