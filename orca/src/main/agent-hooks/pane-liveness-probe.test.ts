import { describe, expect, it } from 'vitest'
import { resolvePaneLiveness } from './pane-liveness-probe'
import { makePaneKey } from '../../shared/stable-pane-id'

const LEAF = '11111111-1111-4111-8111-111111111111'
const PANE = makePaneKey('tab-1', LEAF)

describe('resolvePaneLiveness', () => {
  it('reports the live PTY identity that a hook must agree with', () => {
    expect(
      resolvePaneLiveness({
        paneKey: PANE,
        getLivePane: () => ({ launchToken: 'pane-token', worktreeId: 'repo::/wt/a' }),
        hasPersistedTab: () => false
      })
    ).toEqual({ presence: 'live', launchToken: 'pane-token', worktreeId: 'repo::/wt/a' })
  })

  it('omits the token when this runtime minted none', () => {
    expect(
      resolvePaneLiveness({
        paneKey: PANE,
        getLivePane: () => ({ launchToken: null, worktreeId: 'repo::/wt/a' }),
        hasPersistedTab: () => false
      })
    ).toEqual({ presence: 'live', worktreeId: 'repo::/wt/a' })
  })

  // Why not live: the persisted layout is history. It can name a pane the renderer has not
  // reattached yet OR one whose process died while Orca was down, and this issue is precisely that
  // a self-consistent historical identity can still be a dead pane. Accepted, but visibly so.
  it('reports a session tab with no live PTY as unconfirmed, never live', () => {
    expect(
      resolvePaneLiveness({
        paneKey: PANE,
        getLivePane: () => null,
        hasPersistedTab: () => true
      })
    ).toEqual({ presence: 'unconfirmed', reason: 'tab_without_live_pty' })
  })

  // Why the startup window and a dead pane must not read the same: with no runtime there is nothing
  // to ask yet, so the answer is silent doubt instead of a claim about the pane.
  it('stays silently unknown while this process has no runtime to ask', () => {
    expect(
      resolvePaneLiveness({
        paneKey: PANE,
        getLivePane: () => undefined,
        hasPersistedTab: () => true
      })
    ).toEqual({ presence: 'unknown' })
  })

  it('reports absent only when neither a PTY nor the session knows the pane', () => {
    expect(
      resolvePaneLiveness({
        paneKey: PANE,
        getLivePane: () => null,
        hasPersistedTab: () => false
      })
    ).toEqual({ presence: 'absent' })
  })

  it('lets the live PTY decide even when the session does not list the tab yet', () => {
    expect(
      resolvePaneLiveness({
        paneKey: PANE,
        getLivePane: () => ({ launchToken: 'pane-token', worktreeId: 'repo::/wt/a' }),
        hasPersistedTab: () => false
      })
    ).toEqual({ presence: 'live', launchToken: 'pane-token', worktreeId: 'repo::/wt/a' })
  })

  it('stays unknown while the session cannot be read', () => {
    expect(
      resolvePaneLiveness({ paneKey: PANE, getLivePane: () => null, hasPersistedTab: () => null })
    ).toEqual({ presence: 'unknown' })
  })

  it('stays unknown for a legacy pane key that maps to no durable tab', () => {
    expect(
      resolvePaneLiveness({
        paneKey: 'tab-1:0',
        getLivePane: () => null,
        hasPersistedTab: () => false
      })
    ).toEqual({ presence: 'unknown' })
  })
})
