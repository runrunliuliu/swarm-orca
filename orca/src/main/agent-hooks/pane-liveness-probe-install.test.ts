import { describe, expect, it } from 'vitest'
import { buildPaneLivenessProbe } from './pane-liveness-probe-install'
import { makePaneKey } from '../../shared/stable-pane-id'

const LEAF = '11111111-1111-4111-8111-111111111111'
const PANE = makePaneKey('tab-1', LEAF)
const store = { getWorktreeIdForTab: () => 'repo::/wt/a' }

describe('buildPaneLivenessProbe', () => {
  // Why: orcad binds the hook listener before it constructs the runtime, and startup spool can be
  // draining at that moment. The session tab may well exist, but with no runtime there is nothing
  // to ask — the answer must be silent doubt, not `absent`/`unconfirmed` about the pane.
  it('answers unknown while the runtime is not bound yet, even with a session tab', () => {
    expect(buildPaneLivenessProbe({ getRuntime: () => null, getStore: () => store })(PANE)).toEqual(
      { presence: 'unknown' }
    )
  })

  it('reports a session tab without a live PTY as unconfirmed once the runtime answers', () => {
    expect(
      buildPaneLivenessProbe({
        getRuntime: () => ({ getLivePaneAgentIdentity: () => null }),
        getStore: () => store
      })(PANE)
    ).toEqual({ presence: 'unconfirmed', reason: 'tab_without_live_pty' })
  })

  it('answers unknown without a store to read the session from', () => {
    expect(
      buildPaneLivenessProbe({
        getRuntime: () => ({ getLivePaneAgentIdentity: () => null }),
        getStore: () => null
      })(PANE)
    ).toEqual({ presence: 'unknown' })
  })
})
