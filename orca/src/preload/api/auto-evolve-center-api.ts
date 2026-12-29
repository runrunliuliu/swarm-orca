import type {
  AutoEvolveAttentionState,
  AutoEvolveAttentionTarget,
  AutoEvolveCenterDiagnosticsContext,
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterPerfReport,
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveLiveRequest,
  AutoEvolveLiveResult
} from '../../shared/auto-evolve-center-types'

export type AutoEvolveCenterApi = {
  /** Single entry point; the main process whitelists the center actions. */
  request: (
    request: AutoEvolveCenterRequest,
    diagnostics?: AutoEvolveCenterDiagnosticsContext
  ) => Promise<AutoEvolveCenterResult>
  /** Host-private live discovery & issue-filing configuration (#341). */
  live: (request: AutoEvolveLiveRequest) => Promise<AutoEvolveLiveResult>
  /** App-resident snapshot feed (#392): pushes shared state to every window;
   *  returns the unsubscribe function. */
  subscribeFeed: (listener: (message: AutoEvolveCenterFeedMessage) => void) => () => void
  /** Ask the resident feed for a coalesced read; resolves when it settles. */
  refreshFeed: (diagnostics?: AutoEvolveCenterDiagnosticsContext) => Promise<void>
  /** Renderer-measured timings for the main-owned diagnostics sink (#651). */
  reportDiagnostics?: (report: AutoEvolveCenterPerfReport) => Promise<void>
  /** Main-process deduplicated cross-window attention state (#395). */
  getAttentionState?: () => Promise<AutoEvolveAttentionState>
  /** Local reminder snooze only — never alters request deadline or authorization. */
  snoozeAttention?: (key: string, delayMs: number) => Promise<AutoEvolveAttentionState>
  dismissAttention?: (key: string) => Promise<AutoEvolveAttentionState>
  onAttentionUpdated?: (listener: (state: AutoEvolveAttentionState) => void) => () => void
  onNavigate?: (listener: (target: AutoEvolveAttentionTarget) => void) => () => void
}
