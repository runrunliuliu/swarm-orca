import { describe, expect, it } from 'vitest'
import { TerminalCreateParams } from './terminal-unary-params'
import { WorkerStartParams } from './orchestration-worker-start-params'

// Issue #237 direction D: `orchestrate` opts an agent-pane create into a self-Run (`auto_pane`)
// so the pane has a durable `run:<id>` mailbox. The flag is honored only by the two agent-session
// RPC handlers; worker/dispatch spawn paths call the runtime directly and can never set it.
describe('TerminalCreateParams.orchestrate', () => {
  it('is absent when a client does not send it', () => {
    expect(
      TerminalCreateParams.parse({ worktree: 'path:/opt/app', command: 'bash' }).orchestrate
    ).toBeUndefined()
  })

  it('accepts orchestrate beside an agent launch', () => {
    for (const agentLaunch of [
      { startupAgent: 'codex' },
      { launchAgent: 'codex' },
      { launchConfig: { agentArgs: '', agentEnv: {} } }
    ]) {
      expect(
        TerminalCreateParams.parse({
          worktree: 'path:/opt/app',
          ...agentLaunch,
          orchestrate: true
        }).orchestrate
      ).toBe(true)
    }
  })

  it('refuses orchestrate without an agent launch', () => {
    for (const params of [
      { worktree: 'path:/opt/app' },
      { worktree: 'path:/opt/app', command: 'bash' },
      { worktree: 'path:/opt/app', controllerLaunch: { schemaVersion: 1 }, command: '/bin/ctrl' }
    ]) {
      expect(() => TerminalCreateParams.parse({ ...params, orchestrate: true })).toThrow()
    }
  })
})

describe('worker-start orchestrate suppression (#237)', () => {
  it('drops an orchestrate member even if a client sends one', () => {
    // Worker/dispatch spawns must never become nested coordinators: their mailboxes are
    // `dispatch:<id>`, and an auto_pane Run would hijack that routing. The params schema has no
    // such member, so zod strips it before the handler ever sees it.
    const parsed = WorkerStartParams.parse({
      from: 'term_coord',
      task: 'do the thing',
      orchestrate: true
    })
    expect(parsed).not.toHaveProperty('orchestrate')
  })
})
