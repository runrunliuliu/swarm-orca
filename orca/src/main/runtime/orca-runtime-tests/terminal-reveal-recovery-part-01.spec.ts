import { describe, expect, it } from 'vitest'
import {
  classifyTerminalRevealFailure,
  createTerminalRevealWarning
} from '../orca-runtime-terminal-reveal-recovery'
import {
  describeWorkerTerminalDiscovery,
  readTerminalRevealReasonCode
} from '../rpc/methods/orchestration/worker/worker-topology'

// Why a fragment of its own: part-05 is a terminal-creation characterization file already close to
// its counted-line budget, and this block is about the receipt vocabulary (issue #69), not creation.
// `orca-runtime-test-fragment-coverage.test.ts` fails if the entrypoint stops importing it.
describe('terminal reveal recovery receipts', () => {
  const handle = 'term_receipt_fixture'

  it('classifies the messages the production paths actually throw', () => {
    // Why the real strings: the classifier is only as good as the messages it is proven against,
    // and a hand-written approximation proves nothing about the three call sites.
    expect(classifyTerminalRevealFailure()).toBe('no_renderer')
    // src/main/window/runtime-window-lifecycle.ts — reveal reply deadline.
    expect(classifyTerminalRevealFailure(new Error('Terminal reveal timed out'))).toBe(
      'renderer_timeout'
    )
    // src/main/window/runtime-window-lifecycle.ts — no main window to send to.
    expect(classifyTerminalRevealFailure(new Error('runtime_unavailable'))).toBe(
      'renderer_unavailable'
    )
    // src/renderer/src/hooks/ipc-events/terminal-presentation-ipc-bridge.ts — split target gone.
    expect(classifyTerminalRevealFailure(new Error('Terminal tab tab-1 not found'))).toBe(
      'renderer_rejected'
    )
  })

  it('keeps a suffixed availability message out of the rejection bucket', () => {
    // Why: `_unavailable` without a trailing anchor — the label must not depend on the exact suffix
    // a future runtime appends, and both codes are renderer-recoverable so nothing else shifts.
    expect(classifyTerminalRevealFailure(new Error('runtime_unavailable:retry'))).toBe(
      'renderer_unavailable'
    )
  })

  // The three states `describeWorkerTerminalDiscovery` must tell apart. Anything but "recognised
  // reveal failure" has to stay `undefined`: a discovery record means "no tab ever hosted this
  // PTY", and recording it for an unrelated warning would fence a healthy terminal's release.
  it('state 1 — no warning means the tab was adopted, so there is no record', () => {
    expect(describeWorkerTerminalDiscovery(handle, undefined)).toBeUndefined()
    expect(describeWorkerTerminalDiscovery(handle, '')).toBeUndefined()
  })

  it('state 2 — a reason code alone is enough to record the failure', () => {
    expect(describeWorkerTerminalDiscovery(handle, createTerminalRevealWarning(handle))).toEqual({
      discoverable: false,
      reason: 'no_renderer',
      closeCommand: `orca terminal close --terminal ${handle}`
    })
    expect(
      describeWorkerTerminalDiscovery(
        handle,
        createTerminalRevealWarning(handle, new Error('Terminal reveal timed out'))
      )
    ).toEqual({
      discoverable: false,
      reason: 'renderer_timeout',
      closeCommand: `orca terminal close --terminal ${handle}`,
      focusCommand: `orca terminal focus --terminal ${handle}`
    })
  })

  it('state 2 — a provider that states only the code still records the failure', () => {
    // Why: the code is the structured fact; it must not need the sentence around it to be believed.
    expect(describeWorkerTerminalDiscovery(handle, 'Reason code: renderer_rejected.')).toEqual({
      discoverable: false,
      reason: 'renderer_rejected',
      closeCommand: `orca terminal close --terminal ${handle}`,
      focusCommand: `orca terminal focus --terminal ${handle}`
    })
  })

  it('state 2 (legacy) — a pre-code row is read from its frozen sentence only', () => {
    const legacy = `Terminal ${handle} is running, but Orca could not make it discoverable. Run \`orca terminal focus --terminal ${handle}\` to reveal and focus it.`
    expect(describeWorkerTerminalDiscovery(handle, legacy)).toEqual({
      discoverable: false,
      closeCommand: `orca terminal close --terminal ${handle}`,
      focusCommand: `orca terminal focus --terminal ${handle}`
    })
  })

  it('state 3 — an unrelated create warning is not a discoverability verdict', () => {
    // Why: this is the bug R3 found. `warning` is an open string on the create contract, so
    // "carries a warning" must not be read as "no renderer adopted it" — that would mark a healthy
    // terminal undiscoverable and fence its release forever (issue #69).
    expect(
      describeWorkerTerminalDiscovery(handle, 'Terminal is running with a reduced launch mode.')
    ).toBeUndefined()
    expect(
      describeWorkerTerminalDiscovery(handle, 'Runtime restart cleared this terminal history.')
    ).toBeUndefined()
  })

  it('does not let a renderer message spoof the reason code', () => {
    // The warning quotes the renderer's own error before it declares the code, and the quoted half
    // is renderer-controlled. `readTerminalRevealReasonCode` takes the last match, which is the one
    // the writer appended — so an echoed "Reason code" cannot decide the verdict.
    const warning = createTerminalRevealWarning(
      handle,
      new Error('tab closed. Reason code: no_renderer')
    )
    expect(warning.indexOf('Reason code: no_renderer')).toBeLessThan(
      warning.indexOf('Reason code: renderer_rejected')
    )
    expect(readTerminalRevealReasonCode(warning)).toBe('renderer_rejected')
    expect(describeWorkerTerminalDiscovery(handle, warning)).toMatchObject({
      discoverable: false,
      reason: 'renderer_rejected',
      focusCommand: `orca terminal focus --terminal ${handle}`
    })
  })

  it('stops naming a runnable terminal close in the prose it hands a reader', () => {
    for (const warning of [
      createTerminalRevealWarning(handle),
      createTerminalRevealWarning(handle, new Error('Terminal reveal timed out'))
    ]) {
      expect(warning).not.toContain(`orca terminal close --terminal ${handle}`)
      expect(warning).toContain('worker-release')
      expect(warning).toContain('discovery.closeCommand')
    }
  })

  // Why (review NIT-1): the previous last sentence gated the close on "a release that reports this
  // surface unreachable", and no release receipt can report that state — the retainedReason union
  // has no `unreachable` member. The sentence pointed at a gate the reader would never find, which
  // reads weaker than the rule it stands for, while
  // `skill-guides/orchestration/references/recovery-and-cleanup.md` says it plainly: no receipt
  // licenses a terminal-only close, and stopping a process without a release is an owner decision
  // taken outside the procedure.
  it('names no gate that the receipt cannot reach', () => {
    for (const warning of [
      createTerminalRevealWarning(handle),
      createTerminalRevealWarning(handle, new Error('Terminal reveal timed out'))
    ]) {
      expect(warning).toContain('No release receipt licenses a terminal-only close')
      expect(warning).toContain('owner decision taken outside this procedure')
      // The invented receipt state must not come back in any phrasing.
      expect(warning).not.toMatch(/reports this surface unreachable/)
      expect(warning).not.toContain('last resort')
    }
  })
})
