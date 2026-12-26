import { describe, expect, it } from 'vitest'
import { TerminalCreateParams } from './terminal-unary-params'

// Issue #587: `surfaceOwner: false` is the RPC-visible form of the runtime's
// silent-visible create — a persisted tab aligned with ORCA_PANE_KEY that neither
// steals focus nor switches workspaces. Only `false` is meaningful; the handler
// forwards nothing otherwise.
describe('TerminalCreateParams.surfaceOwner', () => {
  it('is absent when a client does not send it', () => {
    expect(
      TerminalCreateParams.parse({ worktree: 'path:/opt/app', command: 'bash' }).surfaceOwner
    ).toBeUndefined()
  })

  it('accepts surfaceOwner beside an agent launch', () => {
    for (const surfaceOwner of [true, false]) {
      expect(
        TerminalCreateParams.parse({
          worktree: 'path:/opt/app',
          startupAgent: 'codex',
          surfaceOwner
        }).surfaceOwner
      ).toBe(surfaceOwner)
    }
  })

  it('rejects a non-boolean surfaceOwner', () => {
    for (const surfaceOwner of ['false', 0, null, {}]) {
      expect(() =>
        TerminalCreateParams.parse({
          worktree: 'path:/opt/app',
          startupAgent: 'codex',
          surfaceOwner
        })
      ).toThrow()
    }
  })
})
