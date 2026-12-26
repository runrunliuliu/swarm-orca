// @ts-nocheck -- mechanically split from OrcaRuntimeService; behavior is covered by AST equivalence and characterization tests.
import { OrcaRuntimeWithCreateTerminal } from './orca-runtime-create-terminal'
import type { RuntimeTerminalCreate } from '../../shared/runtime-types'
import type { TerminalSurfaceCloseTarget } from '../../shared/terminal-surface-close-target'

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
      // already coordinates a Run keeps it instead of accumulating self-Runs. A retired Run is
      // not "current" — the pane gets a fresh one (Phase 2 retirement means the pane is new).
      const existing = db.getCurrentRunForPane(paneKey)
      if (existing && !existing.retired_at) {
        return { ...terminal, orchestrationRunId: existing.id }
      }
      // A dispatch-owned pane already has its dispatch:<id> mailbox; an auto_pane Run would
      // outrank it in recipient routing, so self-binding must yield to the dispatch.
      if (db.getActiveDispatchForIdentity(terminal.handle, paneKey)) {
        return terminal
      }
      return {
        ...terminal,
        orchestrationRunId: db.createRun({
          objective: `Auto pane mailbox (${terminal.title ?? terminal.handle})`,
          coordinatorHandle: terminal.handle,
          coordinatorPaneKey: paneKey,
          kind: 'auto_pane'
        }).id
      }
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

  /**
   * #237 Phase 3: paneKey-keyed variant for spawn paths that never see a RuntimeTerminalCreate
   * (the desktop `pty:spawn` IPC commit). Same contract as createPaneOrchestrationRun — idempotent
   * per pane, never resurrects a retired Run, best-effort with a null return instead of a throw.
   */
  async ensurePaneOrchestrationRun(params: {
    paneKey: string
    title?: string | null
  }): Promise<string | null> {
    try {
      const db = this.getOrchestrationDb()
      const existing = db.getCurrentRunForPane(params.paneKey)
      if (existing && !existing.retired_at) {
        return existing.id
      }
      // UI panes have no term_ handle yet, so probe dispatch ownership by paneKey alone (the
      // empty handle matches nothing and the lookup falls through to its pane branches).
      if (db.getActiveDispatchMailboxOwners('', params.paneKey).length > 0) {
        return null
      }
      return db.createRun({
        objective: `Auto pane mailbox (${params.title ?? params.paneKey})`,
        coordinatorHandle: null,
        coordinatorPaneKey: params.paneKey,
        kind: 'auto_pane'
      }).id
    } catch (error) {
      console.warn('[pty-spawn] orchestrate run creation failed:', error)
      return null
    }
  }

  /**
   * PaneKeys of every leaf a surface close is about to destroy, collected while the graph still
   * lists them. Only explicit closes reach `closeTerminalSurface` — app quit and raw PTY exit do
   * not — so this is the retirement boundary #237 Phase 2 wants: the pane is gone for good.
   */
  paneKeysForTerminalSurfaceClose(target: TerminalSurfaceCloseTarget): string[] {
    const paneKeys = new Set<string>()
    for (const leaf of this.leaves.values()) {
      const inTarget =
        target.kind === 'tab'
          ? leaf.tabId === target.tabId
          : leaf.tabId === target.tabId && leaf.leafId === target.leafId
      if (!inTarget || !leaf.ptyId) {
        continue
      }
      const paneKey = this.ptysById.get(leaf.ptyId)?.paneKey
      if (paneKey) {
        paneKeys.add(paneKey)
      }
    }
    return [...paneKeys]
  }

  /**
   * Retires each pane's unpromoted `auto_pane` Runs after an explicit close committed. paneKeys
   * come from the pre-close leaf scan; ptyIdsToKill is the union fallback because a renderer-led
   * close can outrun the leaf graph while the dropped PTY records still exist until the caller
   * kills them. Best-effort: a mailbox failure must never break the close, and promoted/manual
   * Runs are untouched by the DB predicate.
   */
  retireAutoPaneRunsForClosedSurface(
    paneKeys: readonly string[],
    ptyIdsToKill: readonly string[]
  ): void {
    const closingPaneKeys = new Set(paneKeys)
    for (const ptyId of ptyIdsToKill) {
      const paneKey = this.ptysById.get(ptyId)?.paneKey
      if (paneKey) {
        closingPaneKeys.add(paneKey)
      }
    }
    if (closingPaneKeys.size === 0) {
      return
    }
    try {
      const db = this.getOrchestrationDb()
      for (const paneKey of closingPaneKeys) {
        for (const run of db.runsBoundToPane(paneKey)) {
          db.retireUnpromotedAutoPaneRun(run.id)
        }
      }
    } catch (error) {
      console.warn('[runtime] auto_pane run retirement failed:', error)
    }
  }

  /**
   * #585: a live pane can be re-minted to a new `tabId:leafId` after its Run was created (renderer
   * materialization, break-out). Follow the live key on the Run this PTY coordinates, so `check`
   * keeps resolving through the mailbox `send` already routes to. Best-effort, like the rest of
   * this file: a mailbox repair must never fail a graph statement.
   */
  reconcileBoundRunPaneKeyForPty(
    ptyId: string,
    previousPaneKey: string | null,
    nextPaneKey: string | null
  ): void {
    if (!nextPaneKey || previousPaneKey === nextPaneKey) {
      return
    }
    const handle = this.handleByPtyId.get(ptyId) ?? null
    if (!handle && !previousPaneKey) {
      return
    }
    // Why: a graph statement must not create orchestration.db (or start federation/repoints) on a
    // runtime that never initialized orchestration; only an already-open DB is repaired.
    const db = this.getExistingOrchestrationDb()
    if (!db) {
      return
    }
    try {
      db.rekeyRunCoordinatorPaneKey({
        handle,
        previousPaneKey,
        nextPaneKey
      })
    } catch (error) {
      console.warn('[runtime] run pane-key rekey failed:', error)
    }
  }
}
