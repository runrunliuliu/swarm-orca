// The receipts and classifier for a terminal that was spawned but never adopted into a tab.
//
// Why this lives outside `orca-runtime-core.ts`: that file is a 46-importer shared core under the
// 300-counted-line `max-lines` gate, and the reveal-recovery vocabulary is single-purpose. Keeping
// it here costs the core nothing, and the only writer of a reason code no longer sits 400 lines
// away from its only reader (`worker-topology.ts`). Issue #69.
//
// Why this file has no imports at all: that is what keeps the edge one-way. `orca-runtime-core.ts`
// and `worker-topology.ts` both import this module and nothing here may import either of them back,
// so the facade cannot acquire a cycle as it grows. Renaming or removing an export here also means
// editing the re-export block in `orca-runtime-core.ts`: that file is `// @ts-nocheck`, so the
// compiler will not notice on its own, and `orca-runtime-core-reexport-guard.test.ts` is the
// assertion that turns the mistake into a `tsc` error instead of 46 importers silently reading
// `any`.

// Why a reason code and not only prose: the two ways a create loses discoverability need different
// recoveries. `no_renderer` means no renderer channel exists at all, so the channel-dependent
// `terminal focus` advice cannot work on that host. Callers that must act on the fact (worker
// receipts, release projections) read the code, not the prose.
export const TERMINAL_REVEAL_REASON_CODE_PREFIX = 'Reason code:'

export type TerminalRevealFailureReason =
  | 'no_renderer'
  | 'renderer_unavailable'
  | 'renderer_timeout'
  | 'renderer_rejected'

export function classifyTerminalRevealFailure(error?: unknown): TerminalRevealFailureReason {
  // Why: no error means there was no channel to fail on — createTerminal passes none exactly when
  // this runtime has nobody to ask, which is not a renderer rejection.
  if (error === undefined || error === null) {
    return 'no_renderer'
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/timed?\s*out|timeout/i.test(message)) {
    return 'renderer_timeout'
  }
  // Why no `$` anchor after `_unavailable`: the production message is `runtime_unavailable` today,
  // but a suffixed variant (`runtime_unavailable:retry`) would fall through to `renderer_rejected`.
  // Both are renderer-recoverable, so this only protects the label, not a decision.
  if (/_unavailable|window (?:is )?closed|no window/i.test(message)) {
    return 'renderer_unavailable'
  }
  return 'renderer_rejected'
}

export function describeTerminalRevealRecovery(handle: string, error?: unknown) {
  const reason = classifyTerminalRevealFailure(error)
  return {
    reason,
    // True when a renderer can still adopt the tab; `no_renderer` cannot until one attaches.
    rendererRecoverable: reason !== 'no_renderer',
    commands: {
      list: 'orca terminal list',
      focus: `orca terminal focus --terminal ${handle}`,
      close: `orca terminal close --terminal ${handle}`
    }
  }
}

export function createTerminalRevealWarning(handle: string, error?: unknown): string {
  const { reason, rendererRecoverable, commands } = describeTerminalRevealRecovery(handle, error)
  const message = error instanceof Error ? error.message.trim() : ''
  const detail = message ? ` Reason: ${message}.` : ''
  // Why: only promise the renderer-dependent command when a renderer can still adopt the tab;
  // otherwise the receipt sends the reader to a command that no-ops on that same host.
  const adoption = rendererRecoverable
    ? `Run \`${commands.focus}\` to reveal and focus it.`
    : `No renderer is attached, so \`${commands.focus}\` cannot adopt it until one is.`
  // Why this reads the way it does (issue #69): the prose used to hand the reader a runnable
  // `orca terminal close` gated only on "once its Dispatch is settled". Settled-but-not-released is
  // exactly the state where closing burns the only evidence the terminal existed, and under
  // `no_renderer` the focus advice next to it silently no-ops, so availability itself recommended
  // `close`. The runnable form is therefore withheld: release stays the entrance, and the one
  // terminal-only stop is carried as `discovery.closeCommand` on the structured receipt.
  // Why the last sentence names no release state (review NIT-1): an earlier revision gated the
  // close on "a release that reports this surface unreachable", and no receipt can report that —
  // the retainedReason union has no `unreachable` member. A gate a reader cannot find is weaker
  // than the rule it stands for, so the sentence now says what
  // `skill-guides/orchestration/references/recovery-and-cleanup.md` says: no receipt licenses a
  // terminal-only close, and stopping a process without a release is an owner decision taken
  // outside this procedure.
  return [
    `Terminal ${handle} is running, but Orca could not make it discoverable.${detail}`,
    `${TERMINAL_REVEAL_REASON_CODE_PREFIX} ${reason}.`,
    adoption,
    `\`${commands.list}\` locates the handle until its Dispatch is settled, and the settling entrance is always \`worker-release\` — release first, and never substitute a terminal-only close for it. No release receipt licenses a terminal-only close, so \`orca terminal close\` settles nothing here: when a process really must be stopped and no release can prove it, that is an owner decision taken outside this procedure, and the command stays recorded on the effect as \`discovery.closeCommand\` rather than proposed as a step.`
  ].join(' ')
}
