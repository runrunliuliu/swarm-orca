import { defineMethod } from '../../../core'
import { PeerBridgeRawParams } from '../../../../../../shared/rpc-contract/orchestration-peer-params'
import { runPeerLaunch } from './peer-launch-method'
import { runPeerList } from './peer-list-method'
import { runPeerStatus } from './peer-status-method'
import { runPeerStop } from './peer-stop-method'

/**
 * The four frozen RPC verbs of `orchestration.peer.v1` (M0 §8.1; `peerList` read-only, #174).
 *
 * The params schema is `z.unknown()` on purpose: each handler reads its own envelope, so an unknown
 * schema version or an unknown member is refused with `peer_schema_unsupported` instead of the
 * dispatcher's generic parse error. A caller cannot tell those apart by message text, and the
 * contract names this code.
 */
export const ORCHESTRATION_PEER_METHODS = [
  defineMethod({
    name: 'orchestration.peerLaunch',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerLaunch(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerList',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerList(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerStatus',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerStatus(params, ctx)
  }),
  defineMethod({
    name: 'orchestration.peerStop',
    params: PeerBridgeRawParams,
    handler: (params, ctx) => runPeerStop(params, ctx)
  })
]
