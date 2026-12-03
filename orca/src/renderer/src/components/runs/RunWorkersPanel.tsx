import React from 'react'
import { AgentStateDot } from '@/components/AgentStateDot'
import {
  perRunStopAvailability,
  workerDotState,
  workerTerminalLink
} from '@/lib/peer-runs-projection'
import type { WorkerListWire } from '@/lib/runs-wire-types'
import { translate } from '@/i18n/i18n'

/**
 * The minimum Workers tab (D6, #141; design §3.5B).
 *
 * Every row is a native fact: `liveness.verdict` (`live` / `unverifiable` / `exited`) comes from the
 * fleet projection, the stage from the Dispatch/Task record, and the glyph from the app's canonical
 * agent-state vocabulary. Nothing here polls a terminal, parses output or keeps its own status.
 *
 * A failed list read keeps the last rows visible and says they may be stale: a lost connection must
 * never look like "the Workers exited".
 */

export type WorkerListCall = (args: {
  run: string
  cursor?: string
  limit?: number
}) => Promise<WorkerListWire>

const PAGE_LIMIT = 50

export function RunWorkersPanel({
  runId,
  callList,
  onOpenTerminal
}: {
  runId: string
  callList: WorkerListCall
  onOpenTerminal?: (handle: string) => void
}): React.JSX.Element {
  const [workers, setWorkers] = React.useState<WorkerListWire['workers']>([])
  const [nextCursor, setNextCursor] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [failure, setFailure] = React.useState<string | null>(null)
  const stop = perRunStopAvailability()

  const load = React.useCallback(
    async (cursor: string | null) => {
      setLoading(true)
      try {
        const page = await callList({
          run: runId,
          limit: PAGE_LIMIT,
          ...(cursor ? { cursor } : {})
        })
        setWorkers((current) => (cursor ? [...current, ...page.workers] : page.workers))
        setNextCursor(page.page?.nextCursor ?? null)
        setFailure(null)
      } catch (error) {
        setFailure(error instanceof Error ? error.message : String(error))
      } finally {
        setLoading(false)
      }
    },
    [callList, runId]
  )

  React.useEffect(() => {
    void load(null)
  }, [load])

  return (
    <div className="space-y-2" data-run-workers-panel={runId}>
      {failure ? (
        <p className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive">
          {translate(
            'components.runs.workers.stale',
            'The host did not answer ({{value0}}). Rows below are the last reply and may be stale — a lost connection is not an exit.',
            { value0: failure }
          )}
        </p>
      ) : null}
      {workers.length === 0 && !loading ? (
        <p className="text-[12px] text-muted-foreground">
          {translate(
            'components.runs.workers.empty',
            'No Worker Dispatch has been reported for this Run yet.'
          )}
        </p>
      ) : null}
      <ul className="space-y-1" data-run-workers="">
        {workers.map((worker) => {
          const link = workerTerminalLink(worker)
          const projection = worker.projection
          return (
            <li
              key={worker.dispatchId}
              className="flex items-center gap-2 rounded-md border border-border/60 px-2 py-1.5"
              data-worker-dispatch={worker.dispatchId}
              data-worker-liveness={projection.liveness.verdict}
            >
              <AgentStateDot
                state={workerDotState(projection)}
                size="md"
                title={translate('components.runs.workers.liveness', '{{value0}} · {{value1}}', {
                  value0: projection.liveness.verdict,
                  value1: projection.stage.activity
                })}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-medium">
                  {worker.taskId} · {projection.stage.worker}
                  {projection.stage.detail ? ` · ${projection.stage.detail}` : ''}
                </span>
                <span className="block truncate text-[11px] text-muted-foreground">
                  {translate(
                    'components.runs.workers.meta',
                    'dispatch {{value0}} · {{value1}} · outcome {{value2}}',
                    {
                      value0: worker.dispatchId,
                      value1: projection.liveness.verdict,
                      value2: projection.outcome
                    }
                  )}
                </span>
              </span>
              {link && onOpenTerminal ? (
                <button
                  type="button"
                  className="h-7 shrink-0 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
                  onClick={() => onOpenTerminal(link.handle)}
                >
                  {translate('components.runs.workers.openTerminal', 'Terminal')}
                </button>
              ) : null}
            </li>
          )
        })}
      </ul>
      {nextCursor ? (
        <button
          type="button"
          disabled={loading}
          className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40 disabled:opacity-50"
          onClick={() => void load(nextCursor)}
        >
          {translate('components.runs.workers.loadMore', 'Load more Workers')}
        </button>
      ) : null}
      <p className="text-[11px] text-muted-foreground" data-run-stop-unavailable="">
        {translate(
          'components.runs.workers.stopUnavailable',
          'Per-Run stop is unavailable: {{value0}}',
          {
            value0: stop.reason
          }
        )}
      </p>
    </div>
  )
}
