import { describe, expect, it } from 'vitest'
import { TerminalCreateParams } from './terminal-unary-params'
import { CONTROLLER_LAUNCH_SCHEMA_VERSION } from '../controller-launch'

const controller = { schemaVersion: CONTROLLER_LAUNCH_SCHEMA_VERSION }

describe('TerminalCreateParams.controllerLaunch', () => {
  it('accepts the versioned controller request beside a command', () => {
    expect(
      TerminalCreateParams.parse({
        worktree: 'path:/opt/peer',
        command: '/opt/peer/controller',
        controllerLaunch: controller
      }).controllerLaunch
    ).toEqual(controller)
  })

  it('treats the member as absent when a client does not send it', () => {
    expect(
      TerminalCreateParams.parse({ worktree: 'path:/opt/peer', command: 'bash' }).controllerLaunch
    ).toBeUndefined()
  })

  it('refuses an unknown schema version instead of coercing it to v1', () => {
    expect(() =>
      TerminalCreateParams.parse({
        worktree: 'path:/opt/peer',
        command: '/opt/peer/controller',
        controllerLaunch: { schemaVersion: 2 }
      })
    ).toThrow()
  })

  it('refuses an unknown member inside the versioned request', () => {
    expect(() =>
      TerminalCreateParams.parse({
        worktree: 'path:/opt/peer',
        command: '/opt/peer/controller',
        controllerLaunch: { schemaVersion: 1, hostScope: 'ssh' }
      })
    ).toThrow()
  })

  it('requires a command and refuses an agent launch beside it', () => {
    expect(() =>
      TerminalCreateParams.parse({ worktree: 'path:/opt/peer', controllerLaunch: controller })
    ).toThrow()

    for (const agentLaunch of [
      { startupAgent: 'codex' },
      { launchAgent: 'codex' },
      { launchToken: 'caller-chosen' },
      { agentArgs: 'exec --json -' },
      { launchPreferences: { model: 'gpt-5.6-sol' } },
      { resumeProviderSession: { key: 'session_id', id: 'abc' } },
      {
        launchConfig: { agentArgs: '', agentEnv: {} }
      }
    ]) {
      expect(() =>
        TerminalCreateParams.parse({
          worktree: 'path:/opt/peer',
          command: '/opt/peer/controller',
          controllerLaunch: controller,
          ...agentLaunch
        })
      ).toThrow()
    }
  })
})
