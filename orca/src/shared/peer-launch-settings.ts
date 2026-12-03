import type { PeerLaunchReceiptRecord } from './peer-launch-receipts'

/**
 * The Peer launch settings (D6, #141), split out of `global-settings-types.ts` so that file stays
 * inside the repository's file-size budget.
 *
 * Renderer-writable only, like the Swarm launch terms: a Worker must not be able to install a
 * profile that grants itself a budget, a deadline or a grant reference. Both fields are optional so
 * an older profile keeps loading; an absent profile blocks a launch instead of inventing one.
 */
export type PeerLaunchSettings = {
  /**
   * The `peer-trial-launch-profile-v1` document as JSON text. Why the document and not a path:
   * reading an arbitrary host file is not an authorized renderer capability (`fs:readFile` only
   * reaches registered roots) and a paired runtime has no such read at all. The paths inside the
   * document are validated on the execution host by the bridge, which is the authority.
   */
  peerLaunchProfile?: string
  /**
   * The launches this device submitted, so the Runs view can reopen a trial after a restart. A
   * receipt records what the caller asked for at acceptance time — never a status: every live fact
   * is re-read through `peerStatus`.
   */
  peerLaunchReceipts?: PeerLaunchReceiptRecord[]
}
