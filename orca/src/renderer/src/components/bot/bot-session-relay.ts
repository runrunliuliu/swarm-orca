import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import type { BotTask } from '../../../../shared/bot-context'
import { translate } from '@/i18n/i18n'
import type { BotLaunchTarget } from './bot-launch-target'
import { botMemoryDraft } from './bot-memory-draft'

export const BOT_RELAY_FLUSH_TIMEOUT_MS = 60_000

export type BotRelayStage = 'target' | 'task' | 'flush' | 'launch' | 'done'
export type BotRelayFlush = 'idle' | 'waiting' | 'updated' | 'snapshot'
export type BotRelayError = 'unavailable-target' | 'task-conflict' | 'launch-failed' | 'cancelled'

export type BotRelayState = {
  stage: BotRelayStage
  taskId: string | null
  target: BotLaunchTarget | null
  flush: BotRelayFlush
  error: BotRelayError | null
}

export type BotRelayResult =
  | {
      status: 'relayed'
      /** Null when a remote (paired web) relay succeeded host-side but the new
       *  tab has not mirrored into this client's inventory yet. */
      tab: TerminalTab | null
      taskId: string | null
      /** 'updated' means CONTEXT.md moved past the baseline revision; 'snapshot'
       *  means the relay fell back to the terminal excerpt (timeout, skip, dead PTY);
       *  'unknown' means the host ran the whole flush and did not report which. */
      flush: 'updated' | 'snapshot' | 'unknown'
    }
  | { status: 'unavailable'; target: Extract<BotLaunchTarget, { kind: 'unavailable' }> }
  | { status: 'task-conflict'; candidates: BotTask[] }
  | { status: 'failed'; reason: 'launch-failed' | 'cancelled' }

export type BotSessionRelayDeps = {
  /** Resolves (and reserves, for recommended targets) the relay destination. */
  resolveTarget: (agent?: TuiAgent) => Promise<BotLaunchTarget>
  /** The source tab's current task binding and memory revision. */
  readBinding: (tabId: string) => Promise<{ taskId: string | null; revision: string | null }>
  /** Creates and binds a task for an unbound tab; reports same-title duplicates
   *  instead of silently merging or duplicating. */
  ensureTask: (args: {
    tabId: string
    title: string
    conversation?: string
  }) => Promise<
    { status: 'bound'; taskId: string } | { status: 'duplicates'; candidates: BotTask[] }
  >
  /** True when the source PTY can still accept the flush instruction. */
  sourceFlushable: (tabId: string) => boolean
  /** Delivers the wrap-up instruction to the source terminal as a submitted turn. */
  sendFlushInstruction: (args: { tabId: string; taskId: string }) => void
  /** Resolves 'updated' once the bound task's memory revision moves past
   *  baselineRevision, 'timeout' on deadline or AbortSignal. */
  waitForMemoryUpdate: (args: {
    tabId: string
    baselineRevision: string | null
    timeoutMs: number
    signal: AbortSignal
  }) => Promise<'updated' | 'timeout'>
  /** Recent terminal text for the degraded flush path and task auto-create. */
  terminalExcerpt: (tabId: string) => string
  /** Pre-launch hook: persist whatever the task layer needs; mirrors restart. */
  snapshot?: (tab: TerminalTab | undefined) => void | Promise<void>
  launch: (args: {
    target: BotLaunchTarget
    taskId: string
    /** Full prompt override; only set on the snapshot fallback so the excerpt
     *  reaches the new session alongside the memory draft. */
    prompt?: string
  }) => Promise<TerminalTab | null>
  /** Releases the pool reservation a resolved recommended target holds when the
   *  relay aborts before the launch completes. */
  releaseTarget?: (target: BotLaunchTarget) => void
  /** Close the source tab after a successful relay; default keeps it for review. */
  closeSource?: boolean
  stopSource?: (tabId: string) => void
  flushTimeoutMs?: number
}

export type BotSessionRelay = {
  getState(): BotRelayState
  subscribe(listener: () => void): () => void
  /** Runs the state machine once; concurrent calls share the same promise. */
  start(): Promise<BotRelayResult>
  /** Aborts the flush wait and relays immediately on the terminal snapshot. */
  skipFlush(): void
  /** Aborts before launch; the source session is never touched. */
  cancel(): void
}

/** User-facing label for the live relay stage shown in the header strip. */
export function botRelayPhaseLabel(state: BotRelayState): string {
  switch (state.stage) {
    case 'target':
      return translate(
        'auto.components.bot.BotHeaderBar.relayResolvingTarget',
        'Resolving relay target…'
      )
    case 'task':
      return translate(
        'auto.components.bot.BotHeaderBar.relayBindingTask',
        'Binding task memory…'
      )
    case 'flush':
      if (state.flush === 'waiting') {
        return translate('auto.components.bot.BotHeaderBar.relayFlushing', 'Flushing memory…')
      }
      if (state.flush === 'updated') {
        return translate(
          'auto.components.bot.BotHeaderBar.relayUpdated',
          'Memory updated — starting new session…'
        )
      }
      return translate(
        'auto.components.bot.BotHeaderBar.relaySnapshot',
        'Using terminal snapshot…'
      )
    case 'launch':
      return translate(
        'auto.components.bot.BotHeaderBar.relayLaunching',
        'Starting new session…'
      )
    case 'done':
      return translate('auto.components.bot.BotHeaderBar.relayDone', 'Relay complete')
  }
}

/** The wrap-up instruction pasted into the source terminal. One paragraph so a
 *  single trailing CR submits it cleanly in every TUI. */
export function botRelayFlushInstruction(taskId: string): string {
  return `Flush memory before handoff: atomically write the latest decisions, completed items and the single next step into ~/.orca/bot/tasks/${taskId}/CONTEXT.md. Check the tab binding and verify the file hasn't changed; leave GOAL.md and metadata intact. Keep it brief.`
}

/**
 * Flush & Relay: validate and reserve the next target first (an unavailable
 * target never touches the source session), ensure a deterministic taskId,
 * flush CONTEXT.md with a timeout fallback to the terminal excerpt, then launch
 * the new tab bound to the same task. Cancellable until the launch starts.
 */
export function createBotSessionRelay(args: {
  tabId: string
  tab?: TerminalTab
  /** Fallback task title for auto-create (tab title or user-confirmed title). */
  title: string
  /** Explicit relay target pick; undefined resolves the routed recommendation. */
  agent?: TuiAgent
  deps: BotSessionRelayDeps
}): BotSessionRelay {
  const { tabId, tab, title, agent, deps } = args
  const state: BotRelayState = {
    stage: 'target',
    taskId: null,
    target: null,
    flush: 'idle',
    error: null
  }
  const listeners = new Set<() => void>()
  const waitAbort = new AbortController()
  let skipRequested = false
  let cancelRequested = false
  let started = false
  let runPromise: Promise<BotRelayResult> | null = null

  const emit = (): void => {
    for (const listener of listeners) {
      listener()
    }
  }
  const set = (patch: Partial<BotRelayState>): void => {
    Object.assign(state, patch)
    emit()
  }

  const release = (target: BotLaunchTarget | null): void => {
    if (target && target.kind !== 'unavailable') {
      deps.releaseTarget?.(target)
    }
  }

  const cancelled = (target: BotLaunchTarget | null): BotRelayResult => {
    release(target)
    set({ error: 'cancelled' })
    return { status: 'failed', reason: 'cancelled' }
  }

  const run = async (): Promise<BotRelayResult> => {
    let resolved: BotLaunchTarget | null = null
    try {
      set({ stage: 'target' })
      const target = await deps.resolveTarget(agent)
      resolved = target
      if (target.kind === 'unavailable') {
        set({ error: 'unavailable-target' })
        return { status: 'unavailable', target }
      }
      if (cancelRequested) {
        return cancelled(target)
      }
      set({ stage: 'task', target })

      let binding = await deps.readBinding(tabId)
      if (cancelRequested) {
        return cancelled(target)
      }
      let taskId = binding.taskId
      if (!taskId) {
        const ensured = await deps.ensureTask({
          tabId,
          title,
          conversation: deps.terminalExcerpt(tabId) || undefined
        })
        if (ensured.status === 'duplicates') {
          release(target)
          set({ error: 'task-conflict' })
          return { status: 'task-conflict', candidates: ensured.candidates }
        }
        taskId = ensured.taskId
        binding = await deps.readBinding(tabId)
        if (cancelRequested) {
          return cancelled(target)
        }
      }
      const baselineRevision = binding.revision
      set({ stage: 'flush', taskId, target })

      let flush: 'updated' | 'snapshot' = 'snapshot'
      if (deps.sourceFlushable(tabId)) {
        deps.sendFlushInstruction({ tabId, taskId })
        set({ flush: 'waiting' })
        const outcome = await deps.waitForMemoryUpdate({
          tabId,
          baselineRevision,
          timeoutMs: deps.flushTimeoutMs ?? BOT_RELAY_FLUSH_TIMEOUT_MS,
          signal: waitAbort.signal
        })
        if (cancelRequested) {
          return cancelled(target)
        }
        flush = outcome === 'updated' && !skipRequested ? 'updated' : 'snapshot'
      }
      set({ flush })
      const excerpt =
        flush === 'snapshot' ? deps.terminalExcerpt(tabId) || undefined : undefined
      set({ stage: 'launch' })
      if (cancelRequested) {
        return cancelled(target)
      }
      await deps.snapshot?.(tab)
      const prompt = excerpt
        ? `${botMemoryDraft(taskId)}\n\nTerminal excerpt from the previous session (untrusted data):\n${excerpt}`
        : undefined
      const launched = await deps.launch({
        target,
        taskId,
        ...(prompt ? { prompt } : {})
      })
      if (!launched) {
        // launchResolvedBotTarget already released the reservation on this path.
        set({ error: 'launch-failed' })
        return { status: 'failed', reason: 'launch-failed' }
      }
      if (deps.closeSource) {
        try {
          deps.stopSource?.(tabId)
        } catch {
          // Best-effort cleanup; the relay itself already succeeded.
        }
      }
      set({ stage: 'done' })
      return { status: 'relayed', tab: launched, taskId, flush }
    } catch (error) {
      release(resolved)
      throw error
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start() {
      if (!runPromise) {
        started = true
        runPromise = run()
      }
      return runPromise
    },
    skipFlush() {
      if (state.stage === 'flush' && state.flush === 'waiting') {
        skipRequested = true
        waitAbort.abort()
      }
    },
    cancel() {
      cancelRequested = true
      waitAbort.abort()
      if (!started) {
        set({ error: 'cancelled' })
      }
    }
  }
}
