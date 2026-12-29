import type {
  AutoEvolveCenterDiagnosticsContext,
  AutoEvolveCenterDiagnosticsTrigger,
  AutoEvolveCenterPerfReport,
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult
} from '../../../../shared/auto-evolve-center-types'
import { createBrowserUuid } from '@/lib/browser-uuid'

function roundMs(value: number): number {
  return Math.round(value * 100) / 100
}

export function createAutoEvolveCenterDiagnosticsContext(
  trigger: AutoEvolveCenterDiagnosticsTrigger
): AutoEvolveCenterDiagnosticsContext {
  return { requestId: createBrowserUuid(), trigger }
}

export function reportAutoEvolveCenterDiagnostics(report: AutoEvolveCenterPerfReport): void {
  try {
    void window.api?.autoEvolveCenter?.reportDiagnostics?.(report)?.catch(() => undefined)
  } catch {
    /* diagnostics are best-effort */
  }
}

function outcomeOf(result: AutoEvolveCenterResult | null): AutoEvolveCenterPerfReport['outcome'] {
  if (result === null) {
    return 'error'
  }
  return result.status === 'ok' || result.status === 'unconfigured' ? result.status : 'error'
}

/** Time one `autoEvolveCenter.request` IPC round trip and report renderer-side
 *  timings back to the main-owned sink (#651). */
export async function requestAutoEvolveCenterWithDiagnostics(
  request: AutoEvolveCenterRequest,
  trigger: AutoEvolveCenterDiagnosticsTrigger
): Promise<AutoEvolveCenterResult | null> {
  const api = window.api?.autoEvolveCenter
  if (!api) {
    return null
  }
  const context = createAutoEvolveCenterDiagnosticsContext(trigger)
  const started = performance.now()
  const ipcStarted = performance.now()
  const clickToIpcMs = roundMs(ipcStarted - started)
  try {
    const result = await api.request(request, context)
    const finished = performance.now()
    reportAutoEvolveCenterDiagnostics({
      ...context,
      action: request.action,
      clickToIpcMs,
      ipcMs: roundMs(finished - ipcStarted),
      clickToFeedbackMs: roundMs(finished - started),
      outcome: outcomeOf(result)
    })
    return result
  } catch (cause) {
    const finished = performance.now()
    reportAutoEvolveCenterDiagnostics({
      ...context,
      action: request.action,
      clickToIpcMs,
      ipcMs: roundMs(finished - ipcStarted),
      clickToFeedbackMs: roundMs(finished - started),
      outcome: 'error'
    })
    throw cause
  }
}

/** Local UI feedback timing (expand/filter) with no IPC hop (#651). Call at
 *  event start, then invoke the returned finisher after the state update; the
 *  double rAF approximates the commit+paint boundary for `clickToFeedbackMs`. */
export function trackAutoEvolveCenterUiFeedback(
  trigger: AutoEvolveCenterDiagnosticsTrigger,
  action: string
): () => void {
  const context = createAutoEvolveCenterDiagnosticsContext(trigger)
  const started = performance.now()
  const afterFrame =
    typeof requestAnimationFrame === 'function'
      ? (callback: FrameRequestCallback) => requestAnimationFrame(callback)
      : (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0)
  return () => {
    afterFrame(() => {
      afterFrame(() => {
        reportAutoEvolveCenterDiagnostics({
          ...context,
          action,
          clickToFeedbackMs: roundMs(performance.now() - started),
          outcome: 'ok'
        })
      })
    })
  }
}
