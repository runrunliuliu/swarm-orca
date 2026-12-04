import { describe, expect, it } from 'vitest'
import { judgeAgentHookPaneIdentity } from './agent-hook-pane-identity'

const LIVE = { presence: 'live' as const }
const ABSENT = { presence: 'absent' as const }
const UNKNOWN = { presence: 'unknown' as const }

describe('judgeAgentHookPaneIdentity', () => {
  it('accepts a token-bearing hook for a live pane that holds the same token', () => {
    expect(
      judgeAgentHookPaneIdentity({
        liveness: { presence: 'live', launchToken: 'pane-token', worktreeId: 'repo::/wt/a' },
        launchToken: 'pane-token',
        worktreeId: 'repo::/wt/a'
      })
    ).toBeNull()
  })

  // The reported failure (#182): a shared provider daemon keeps posting the first pane's key and
  // token after that pane is gone, and the write lands on another workspace's dead row.
  it('rejects a token-bearing hook naming a pane this runtime does not have', () => {
    expect(
      judgeAgentHookPaneIdentity({ liveness: ABSENT, launchToken: 'frozen-launch-token' })
    ).toBe('pane_absent')
  })

  it('rejects a hook whose token disagrees with the live pane that owns the key', () => {
    expect(
      judgeAgentHookPaneIdentity({
        liveness: { presence: 'live', launchToken: 'current-pane-token' },
        launchToken: 'previous-pane-token'
      })
    ).toBe('launch_token_mismatch')
  })

  it('rejects a hook claiming another workspace for a live pane', () => {
    expect(
      judgeAgentHookPaneIdentity({
        liveness: { presence: 'live', worktreeId: 'repo::/wt/a' },
        worktreeId: 'repo::/wt/b'
      })
    ).toBe('worktree_mismatch')
  })

  it('accepts path-spelling differences in the same worktree', () => {
    expect(
      judgeAgentHookPaneIdentity({
        liveness: { presence: 'live', worktreeId: 'repo::/wt/a/' },
        worktreeId: 'repo::/wt/a'
      })
    ).toBeNull()
  })

  it('leaves identity-less deliveries alone', () => {
    expect(judgeAgentHookPaneIdentity({ liveness: ABSENT })).toBeNull()
    expect(judgeAgentHookPaneIdentity({ liveness: LIVE })).toBeNull()
  })

  it('never rejects an unconfirmed pane: a session tab with no live PTY still gets its row', () => {
    expect(
      judgeAgentHookPaneIdentity({
        liveness: { presence: 'unconfirmed', reason: 'tab_without_live_pty' },
        launchToken: 'some-token'
      })
    ).toBeNull()
  })

  it('never rejects on doubt: an unknown pane or an unpaired token comparison', () => {
    expect(
      judgeAgentHookPaneIdentity({ liveness: UNKNOWN, launchToken: 'frozen-launch-token' })
    ).toBeNull()
    expect(
      judgeAgentHookPaneIdentity({ liveness: LIVE, launchToken: 'some-token', worktreeId: 'wt' })
    ).toBeNull()
    expect(
      judgeAgentHookPaneIdentity({
        liveness: { presence: 'live', launchToken: 'live-token' },
        worktreeId: 'repo::/wt/a'
      })
    ).toBeNull()
  })
})
