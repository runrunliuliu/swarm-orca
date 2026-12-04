import { worktreeIdsEqual } from './worktree/id'

/** What this runtime can say about the pane a hook claims to come from.
 *
 *  `unknown` is doubt, and doubt never rejects: the only pane knowledge that may drop an event is
 *  an answer the runtime actually has. */
export type AgentHookPaneLiveness =
  | {
      presence: 'live'
      /** The live PTY's own launch token, when this process minted or admitted one. */
      launchToken?: string | null
      worktreeId?: string
    }
  | { presence: 'absent' }
  /** A tab this Orca has, with no live PTY behind it: restored but not reattached yet, or a pane
   *  whose process died while Orca was down. Not proof either way, so the event still lands —
   *  visibly, which is the difference from plain `unknown`. */
  | { presence: 'unconfirmed'; reason: 'tab_without_live_pty' }
  | { presence: 'unknown' }

export type AgentHookPaneLivenessProbe = (paneKey: string) => AgentHookPaneLiveness

export type AgentHookIdentityRejection =
  | 'pane_absent'
  | 'launch_token_mismatch'
  | 'worktree_mismatch'

/**
 * Whether a hook's claimed pane identity contradicts what this runtime observes.
 *
 * Why the launch token: Trae 0.219's shared `app-server` daemon freezes the `ORCA_*` environment of
 * whichever pane started it, so every hook command it runs later keeps posting the first pane's
 * key, worktree and launch token (#182). A launch token is minted per launch and never reused, so
 * a live pane holding a different token is proof the event came from another session — not a
 * reason to write a status row nobody is looking at.
 *
 * Why `absent` requires a token: an identity-less delivery makes no claim to contradict, and the
 * panes that legitimately arrive before their registration settles are exactly the ones a silent
 * drop would strand. A token is a claim, and a claim about a pane this Orca does not own is wrong.
 *
 * Boundary: every comparison here is against the pane the event NAMES, because that is all the hook
 * envelope carries. When the frozen daemon's first pane is still alive, its claim equals that pane's
 * own identity and nothing in the envelope names the session the event actually came from — the
 * provider's session cwd lives in its transcript, which this path must not read. That case is
 * prevented at the launch line (`--no-daemon`), not detected here; see #182.
 */
export function judgeAgentHookPaneIdentity(args: {
  liveness: AgentHookPaneLiveness
  launchToken?: string | null
  worktreeId?: string | null
}): AgentHookIdentityRejection | null {
  if (args.liveness.presence === 'unknown' || args.liveness.presence === 'unconfirmed') {
    return null
  }
  const claimedToken = args.launchToken?.trim() ?? ''
  if (args.liveness.presence === 'absent') {
    return claimedToken ? 'pane_absent' : null
  }
  const liveToken = args.liveness.launchToken?.trim() ?? ''
  if (liveToken && claimedToken && liveToken !== claimedToken) {
    return 'launch_token_mismatch'
  }
  const liveWorktree = args.liveness.worktreeId?.trim() ?? ''
  const claimedWorktree = args.worktreeId?.trim() ?? ''
  // Why the live pane's worktree and not the session's: a hook that claims another workspace than
  // the pane it names is stale identity from a reused key. It is not proof of which session sent
  // the event (both values can be frozen together), so this branch must not be read as one.
  if (liveWorktree && claimedWorktree && !worktreeIdsEqual(liveWorktree, claimedWorktree)) {
    return 'worktree_mismatch'
  }
  return null
}
