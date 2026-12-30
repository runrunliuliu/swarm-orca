import { describe, expect, it } from 'vitest'
import { runProcess } from '../../shared/child-process/run-process'
import { checkoutContextLines } from './checkout-context'

describe.skipIf(process.platform === 'win32')('managed SessionStart context', () => {
  it.each([
    ['primary', 'SessionStart', true],
    ['worktree', 'SessionStart', false],
    ['non-git', 'SessionStart', false],
    ['primary', 'PreToolUse', false]
  ] as const)('%s %s', async (kind, event, expected) => {
    const result = await runProcess({
      program: '/bin/sh',
      args: ['-c', ['payload=$(cat)', ...checkoutContextLines(true)].join('\n')],
      input: JSON.stringify({ hook_event_name: event, tool_input: { event: 'SessionStart' } }),
      env: { ORCA_CHECKOUT_KIND: kind, ORCA_PANE_KEY: 'pane' }
    })
    expect(result.code).toBe(0)
    const output = JSON.parse(result.stdout)
    if (expected) {
      expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart')
      expect(output.hookSpecificOutput.additionalContext).toBeTruthy()
    } else {
      expect(output).toEqual({})
    }
  })
})
