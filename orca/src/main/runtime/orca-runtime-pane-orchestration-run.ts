// @ts-nocheck -- mechanically split from OrcaRuntimeService; behavior is covered by AST equivalence and characterization tests.
import { OrcaRuntimeWithCreateTerminal } from './orca-runtime-create-terminal'
import type { RuntimeTerminalCreate } from '../../shared/runtime-types'

export class OrcaRuntimeWithPaneOrchestrationRun extends OrcaRuntimeWithCreateTerminal {
  /**
   * Issue #237 direction D: `orchestrate` gives a freshly created agent pane its own `auto_pane`
   * Run, so mail addressed to the pane lands in a durable `run:<id>` mailbox instead of the
   * pull-only `run_unbound` bucket. Best-effort by contract — a failure leaves the terminal usable
   * and reports no `orchestrationRunId` (with a warning), because terminal create must never fail
   * because mail plumbing did. Reattach/adopted panes are skipped: binding is a self-claim a new
   * pane makes for itself, never something imposed on a pane that already exists.
   */
  async createPaneOrchestrationRun(
    terminal: RuntimeTerminalCreate
  ): Promise<RuntimeTerminalCreate> {
    if (terminal.isReattach === true) {
      return terminal
    }
    // The background create returns paneKey directly; the renderer-owned path does not, so fall
    // back to the PTY record (or the handle's PTY) which carries it.
    const paneKey =
      terminal.paneKey ??
      (() => {
        const ptyId = terminal.ptyId ?? this.handles.get(terminal.handle)?.ptyId ?? null
        return ptyId ? (this.ptysById.get(ptyId)?.paneKey ?? null) : null
      })()
    if (!paneKey) {
      return terminal
    }
    try {
      const db = this.getOrchestrationDb()
      // Idempotent across dedupe replays and agent-session 'replayed' dispositions: a pane that
      // already coordinates a Run keeps it instead of accumulating self-Runs.
      const runId =
        db.getCurrentRunForPane(paneKey)?.id ??
        db.createRun({
          objective: `Auto pane mailbox (${terminal.title ?? terminal.handle})`,
          coordinatorHandle: terminal.handle,
          coordinatorPaneKey: paneKey,
          kind: 'auto_pane'
        }).id
      return { ...terminal, orchestrationRunId: runId }
    } catch (error) {
      console.warn('[terminal-create] orchestrate run creation failed:', error)
      return {
        ...terminal,
        warning: [
          terminal.warning,
          'orchestration run creation failed; this pane has no durable mailbox'
        ]
          .filter(Boolean)
          .join(' ')
      }
    }
  }
}
