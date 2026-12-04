import { readFileSync } from 'node:fs'
import type { CommandHandler } from '../../dispatch'
import { printResult } from '../../format'
import {
  getOptionalPositiveIntegerFlag,
  getOptionalStringFlag,
  getRequiredStringFlag
} from '../../flags'
import { RuntimeClientError } from '../../runtime/types'
import { PEER_TRIAL_ERROR_CODES } from '../../../shared/orchestration-peer-codes'
import {
  PEER_TRIAL_LIST_DEFAULT_LIMIT,
  PEER_TRIAL_RUNTIME_CAPABILITY,
  PEER_TRIAL_SCHEMA_VERSION,
  type PeerTrialLaunchResult,
  type PeerTrialListResult,
  type PeerTrialStatusResult,
  type PeerTrialStopResult
} from '../../../shared/peer-trial'

type PeerClient = Parameters<CommandHandler>[0]['client']

/**
 * Why a capability gate before the request: an older host answers `method_not_found`, and an agent
 * reading that cannot tell "this host is old" from "your plan was wrong". Refusing here keeps one
 * meaning per answer, and keeps the caller from pasting the same plan into another verb.
 */
async function requirePeerCapability(client: PeerClient): Promise<void> {
  const status = await client.getCliStatus()
  if (!status.result.runtime.reachable) {
    throw new RuntimeClientError(
      'runtime_unavailable',
      'Orca could not verify Peer bridge support on the execution host, so no trial was started. ' +
        'Wait for the execution host to become reachable and retry.'
    )
  }
  if (status.result.runtime.capabilities?.includes(PEER_TRIAL_RUNTIME_CAPABILITY) !== true) {
    throw new RuntimeClientError(
      PEER_TRIAL_ERROR_CODES.capabilityMissing,
      `This Orca host does not implement the Peer bridge (${PEER_TRIAL_RUNTIME_CAPABILITY}). ` +
        'Nothing was started; update Orca on the execution host.'
    )
  }
}

function readPeerLaunchRequest(path: string): unknown {
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    throw new RuntimeClientError(
      PEER_TRIAL_ERROR_CODES.planInvalid,
      `--request ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  try {
    return JSON.parse(content) as unknown
  } catch {
    throw new RuntimeClientError(
      PEER_TRIAL_ERROR_CODES.planInvalid,
      `--request ${path} is not JSON. The launch request is the exact document the bridge hashes.`
    )
  }
}

export const ORCHESTRATION_PEER_HANDLERS: Record<string, CommandHandler> = {
  'orchestration peer-launch': async ({ flags, client, json }) => {
    await requirePeerCapability(client)
    const request = readPeerLaunchRequest(getRequiredStringFlag(flags, 'request'))
    const result = await client.call<PeerTrialLaunchResult>(
      'orchestration.peerLaunch',
      request as Record<string, unknown>
    )
    printResult(result, json, (value) => {
      const effects = value.effectsApplied ? 'applied' : 'replayed, nothing new applied'
      const resolved = value.resolved
      return (
        `Peer trial launch ${value.launchId}: ${value.state} (${effects})\n` +
        `Plan ${value.planSha256}\n` +
        `Resolved peers=${resolved.peers} runs=${resolved.runs} worktrees=${resolved.worktrees} ` +
        `workerLimit=${resolved.workerLimit} controllerLimit=${resolved.controllerLimit} ` +
        `controllerCapacity=${resolved.controllerCapacity}\n` +
        'Launch acceptance is not a running trial: read it with orchestration peer-status.'
      )
    })
  },

  'orchestration peer-list': async ({ flags, client, json }) => {
    await requirePeerCapability(client)
    const cursor = getOptionalStringFlag(flags, 'cursor')
    const result = await client.call<PeerTrialListResult>('orchestration.peerList', {
      schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
      limit: getOptionalPositiveIntegerFlag(flags, 'limit') ?? PEER_TRIAL_LIST_DEFAULT_LIMIT,
      ...(cursor ? { cursor } : {})
    })
    printResult(result, json, (value) => {
      const rows =
        value.launches.length === 0
          ? 'No Peer trial launches are recorded on this host.'
          : value.launches
              .map((launch) => {
                const counts = launch.counts
                return (
                  `${launch.launchId} ${launch.trialId} ${launch.state} ` +
                  `peers=${counts.peers} runs=${counts.runs} worktrees=${counts.worktrees} ` +
                  `workerLimit=${counts.workerLimit} board=${launch.boardEnabled ? 'on' : 'off'}`
                )
              })
              .join('\n')
      return value.nextCursor
        ? `${rows}\nMore Peer trial launches: --cursor ${value.nextCursor}`
        : rows
    })
  },

  'orchestration peer-status': async ({ flags, client, json }) => {
    await requirePeerCapability(client)
    const result = await client.call<PeerTrialStatusResult>('orchestration.peerStatus', {
      schemaVersion: 1,
      launchId: getRequiredStringFlag(flags, 'launch')
    })
    printResult(result, json, (value) => {
      const lines = [
        `Peer trial launch ${value.launchId}: ${value.state}`,
        `Plan ${value.planSha256}`,
        `Launch: ${value.projection.launch.state} (source ${value.projection.launch.source}, ${value.projection.launch.observedAt})`,
        `Scheduler: ${value.projection.scheduler.state} (source ${value.projection.scheduler.source}, ${value.projection.scheduler.observedAt})`,
        `Stop: ${value.projection.stop.state} (source ${value.projection.stop.source}, ${value.projection.stop.observedAt ?? 'never'})`,
        `Trial: ${value.projection.trial.state} (source ${value.projection.trial.source}, ${value.projection.trial.observedAt ?? 'never'})`,
        `Counts: peers=${value.counts.peers} runs=${value.counts.runs} worktrees=${value.counts.worktrees} ` +
          `workerLimit=${value.counts.workerLimit} controllerLimit=${value.counts.controllerLimit} ` +
          `controllerCapacity=${value.counts.controllerCapacity} (source ${value.counts.source})`
      ]
      for (const gap of value.gaps) {
        lines.push(`Gap ${gap.code}: ${gap.detail}`)
      }
      return lines.join('\n')
    })
  },

  'orchestration peer-stop': async ({ flags, client, json }) => {
    await requirePeerCapability(client)
    const result = await client.call<PeerTrialStopResult>('orchestration.peerStop', {
      schemaVersion: 1,
      launchId: getRequiredStringFlag(flags, 'launch'),
      reason: getRequiredStringFlag(flags, 'reason'),
      idempotencyKey: getRequiredStringFlag(flags, 'idempotency-key')
    })
    printResult(result, json, (value) => {
      const replay = value.replayed ? ' (replayed: this request was already accepted)' : ''
      return (
        `Peer trial launch ${value.launchId}: ${value.state} at ${value.acceptedAt}${replay}\n` +
        'Acceptance is not quiescence; confirm the trial stopped with orchestration peer-status.'
      )
    })
  }
}
