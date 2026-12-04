import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentHookServer, _internals } from './server'
import { makePaneKey } from '../../shared/stable-pane-id'
import type { AgentHookPaneLiveness } from '../../shared/agent-hook-pane-identity'
import { buildBody, postHookEvent } from './server.test-fixtures'

const { getCohortAtEmitMock, trackMock } = vi.hoisted(() => ({
  getCohortAtEmitMock: vi.fn(),
  trackMock: vi.fn()
}))

vi.mock('../telemetry/client', () => ({
  track: trackMock
}))

vi.mock('../telemetry/cohort-classifier', () => ({
  getCohortAtEmit: getCohortAtEmitMock
}))

const LEAF = '11111111-1111-4111-8111-111111111111'
const LIVE_PANE = makePaneKey('tab-live', LEAF)
const DEAD_PANE = makePaneKey('tab-dead', LEAF)
const LAUNCH_TOKEN = 'frozen-daemon-launch-token'

beforeEach(() => {
  _internals.resetCachesForTests()
  trackMock.mockReset()
  getCohortAtEmitMock.mockReset()
  getCohortAtEmitMock.mockReturnValue({ nth_repo_added: 2 })
})

afterEach(() => {
  vi.restoreAllMocks()
})

function promptBody(
  paneKey: string,
  launchToken?: string,
  worktreeId?: string
): Parameters<typeof postHookEvent>[1] {
  return buildBody(
    { hook_event_name: 'UserPromptSubmit', prompt: 'do the thing' },
    {
      paneKey,
      tabId: paneKey.slice(0, paneKey.indexOf(':')),
      launchToken,
      ...(worktreeId ? { worktreeId } : {})
    }
  )
}

/** #182: a shared provider daemon replays the first pane's identity, so the row it creates is a
 *  pane nobody is looking at while the real session stays silent. */
describe('agent hook pane identity guard', () => {
  it('drops a live hook that names a pane this runtime does not have', async () => {
    const server = new AgentHookServer()
    server.setPaneLivenessProbe(() => ({ presence: 'absent' }))
    await server.start({ env: 'production' })
    try {
      const response = await postHookEvent(server, promptBody(DEAD_PANE, LAUNCH_TOKEN))

      expect(response.status).toBe(204)
      expect(server.getStatusSnapshot()).toEqual([])
      expect(trackMock).toHaveBeenCalledWith('agent_hook_identity_rejected', {
        reason: 'pane_absent'
      })
    } finally {
      server.stop()
    }
  })

  it('drops a live hook whose token contradicts the pane that owns the key', async () => {
    const server = new AgentHookServer()
    server.setPaneLivenessProbe(() => ({ presence: 'live', launchToken: 'current-pane-token' }))
    await server.start({ env: 'production' })
    try {
      await postHookEvent(server, promptBody(LIVE_PANE, 'previous-pane-token'))

      expect(server.getStatusSnapshot()).toEqual([])
      expect(trackMock).toHaveBeenCalledWith('agent_hook_identity_rejected', {
        reason: 'launch_token_mismatch'
      })
    } finally {
      server.stop()
    }
  })

  it('drops a live hook that claims another workspace than the pane it names', async () => {
    const server = new AgentHookServer()
    server.setPaneLivenessProbe(() => ({ presence: 'live', worktreeId: 'repo::/wt/a' }))
    await server.start({ env: 'production' })
    try {
      await postHookEvent(server, promptBody(LIVE_PANE, undefined, 'repo::/wt/b'))

      expect(server.getStatusSnapshot()).toEqual([])
      expect(trackMock).toHaveBeenCalledWith('agent_hook_identity_rejected', {
        reason: 'worktree_mismatch'
      })
    } finally {
      server.stop()
    }
  })

  it('records the hook for a live pane whose token matches', async () => {
    const server = new AgentHookServer()
    server.setPaneLivenessProbe(() => ({ presence: 'live', launchToken: LAUNCH_TOKEN }))
    await server.start({ env: 'production' })
    try {
      await postHookEvent(server, promptBody(LIVE_PANE, LAUNCH_TOKEN))

      expect(server.getStatusSnapshot()).toEqual([
        expect.objectContaining({ paneKey: LIVE_PANE, state: 'working' })
      ])
      expect(trackMock).not.toHaveBeenCalledWith('agent_hook_identity_rejected', expect.anything())
    } finally {
      server.stop()
    }
  })

  // Why visible: a session tab with no live PTY is either a pane about to be reattached or one whose
  // process is gone. The row stays, but the count/log line is what stops it being silent (#182).
  it('keeps the row and counts it when a session tab has no live PTY', async () => {
    const server = new AgentHookServer()
    server.setPaneLivenessProbe(() => ({
      presence: 'unconfirmed',
      reason: 'tab_without_live_pty'
    }))
    await server.start({ env: 'production' })
    try {
      await postHookEvent(server, promptBody(DEAD_PANE, LAUNCH_TOKEN))

      expect(server.getStatusSnapshot()).toEqual([expect.objectContaining({ paneKey: DEAD_PANE })])
      expect(trackMock).toHaveBeenCalledWith('agent_hook_identity_unconfirmed', {
        reason: 'tab_without_live_pty'
      })
      expect(trackMock).not.toHaveBeenCalledWith('agent_hook_identity_rejected', expect.anything())
    } finally {
      server.stop()
    }
  })

  it('fails open when the runtime cannot answer', async () => {
    const server = new AgentHookServer()
    const probe = vi.fn((): AgentHookPaneLiveness => ({ presence: 'unknown' }))
    server.setPaneLivenessProbe(probe)
    await server.start({ env: 'production' })
    try {
      await postHookEvent(server, promptBody(DEAD_PANE, LAUNCH_TOKEN))

      expect(probe).toHaveBeenCalledWith(DEAD_PANE)
      expect(server.getStatusSnapshot()).toEqual([expect.objectContaining({ paneKey: DEAD_PANE })])
    } finally {
      server.stop()
    }
  })

  it('fails open when the probe throws', async () => {
    const server = new AgentHookServer()
    server.setPaneLivenessProbe(() => {
      throw new Error('runtime exploded')
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await server.start({ env: 'production' })
    try {
      await postHookEvent(server, promptBody(DEAD_PANE, LAUNCH_TOKEN))

      expect(server.getStatusSnapshot()).toEqual([expect.objectContaining({ paneKey: DEAD_PANE })])
    } finally {
      server.stop()
    }
  })

  // The reported path (#182): the stale endpoint made the hook POST fail, so the event reached the
  // next runtime through the spool and replay re-created the dead pane's row with no warning.
  it('drops a spooled event for a pane the runtime does not have', async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), 'orca-hook-identity-'))
    const spoolDir = join(userDataPath, 'agent-hooks', 'spool')
    mkdirSync(spoolDir, { recursive: true })
    const spooled = {
      paneKey: DEAD_PANE,
      source: 'trae',
      launchToken: LAUNCH_TOKEN,
      receivedAt: Date.now(),
      payload: {
        hook_event_name: 'UserPromptSubmit',
        prompt: 'do the thing',
        session_id: 'trae-session-1'
      }
    }
    writeFileSync(join(spoolDir, 'pane-dead.jsonl'), `\n${JSON.stringify(spooled)}\n`)

    const server = new AgentHookServer()
    server.setPaneLivenessProbe(() => ({ presence: 'absent' }))
    await server.start({ env: 'production', userDataPath })
    try {
      expect(server.getStatusSnapshot()).toEqual([])
      expect(trackMock).toHaveBeenCalledWith('agent_hook_identity_rejected', {
        reason: 'pane_absent'
      })
    } finally {
      server.stop()
    }
  })

  it('replays a spooled event for a pane the runtime still owns', async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), 'orca-hook-identity-ok-'))
    const spoolDir = join(userDataPath, 'agent-hooks', 'spool')
    mkdirSync(spoolDir, { recursive: true })
    const spooled = {
      paneKey: LIVE_PANE,
      source: 'trae',
      launchToken: LAUNCH_TOKEN,
      receivedAt: Date.now(),
      payload: {
        hook_event_name: 'UserPromptSubmit',
        prompt: 'do the thing',
        session_id: 'trae-session-1'
      }
    }
    writeFileSync(join(spoolDir, 'pane-live.jsonl'), `\n${JSON.stringify(spooled)}\n`)

    const server = new AgentHookServer()
    server.setPaneLivenessProbe(() => ({ presence: 'live', launchToken: LAUNCH_TOKEN }))
    await server.start({ env: 'production', userDataPath })
    try {
      expect(server.getStatusSnapshot()).toEqual([expect.objectContaining({ paneKey: LIVE_PANE })])
    } finally {
      server.stop()
    }
  })

  it('leaves ingestion unchanged when no probe is installed', async () => {
    const server = new AgentHookServer()
    await server.start({ env: 'production' })
    try {
      await postHookEvent(server, promptBody(DEAD_PANE, LAUNCH_TOKEN))

      expect(server.getStatusSnapshot()).toEqual([expect.objectContaining({ paneKey: DEAD_PANE })])
    } finally {
      server.stop()
    }
  })
})
