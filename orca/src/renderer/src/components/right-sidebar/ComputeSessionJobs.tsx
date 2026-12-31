import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, LoaderCircle, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { ComputeJob, ComputeSession } from '../../../../shared/compute-types'
import { parseJobLogsResult, parseJobsResult, type ComputeInvoke } from './compute-panel-model'

const JOBS_POLL_MS = 5_000
const LOGS_POLL_MS = 2_000
const TERMINAL_JOB_STATES = new Set(['succeeded', 'failed', 'stopped'])

function jobParams(provider: string, providerSessionId: string, extra: Record<string, unknown>) {
  return {
    provider,
    providerSessionId,
    ...extra
  }
}

/**
 * Per-session job list with a selected-job log tail. Logs poll while the job
 * is non-terminal; Phase 2 stdio-rpc events are not bridged to the renderer,
 * so "live" here means a bounded poll of `job logs`.
 */
export function ComputeSessionJobs({
  provider,
  session,
  invoke,
  onChanged
}: {
  provider: string
  session: ComputeSession
  invoke: ComputeInvoke
  onChanged: () => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [jobs, setJobs] = useState<ComputeJob[] | null>(null)
  const [jobsError, setJobsError] = useState<string | null>(null)
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null)
  const [logs, setLogs] = useState('')
  const [logsLoading, setLogsLoading] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const logsRef = useRef('')
  // Why: the session object is rebuilt every panel poll; only its stable id
  // may sit in effect deps or each tick would restart the job/log fetches.
  const providerSessionId = session.providerSessionId

  const loadJobs = useCallback(async () => {
    const response = await invoke('job', jobParams(provider, providerSessionId, { op: 'list' }))
    if (response.ok) {
      setJobs(parseJobsResult(response.result))
      setJobsError(null)
    } else {
      setJobsError(response.error.message)
    }
  }, [invoke, provider, providerSessionId])

  useEffect(() => {
    if (!open) {
      return
    }
    void loadJobs()
    const timer = setInterval(() => void loadJobs(), JOBS_POLL_MS)
    return () => clearInterval(timer)
  }, [open, loadJobs])

  const selectedJob = jobs?.find((job) => job.id === selectedJobId) ?? null
  const selectedJobLive = selectedJob !== null && !TERMINAL_JOB_STATES.has(selectedJob.status)

  useEffect(() => {
    if (!open || !selectedJobId) {
      setLogs('')
      logsRef.current = ''
      return
    }
    let cancelled = false
    const fetchLogs = async (): Promise<void> => {
      setLogsLoading(true)
      const response = await invoke(
        'job',
        jobParams(provider, providerSessionId, { op: 'logs', jobId: selectedJobId })
      )
      if (cancelled) {
        return
      }
      setLogsLoading(false)
      if (response.ok) {
        const text = parseJobLogsResult(response.result)
        // Append-style providers resend the full tail; dedupe on exact repeat.
        if (text !== logsRef.current) {
          logsRef.current = text
          setLogs(text)
        }
      }
    }
    void fetchLogs()
    const timer = setInterval(() => {
      if (selectedJobLive) {
        void fetchLogs()
      }
    }, LOGS_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [open, selectedJobId, selectedJobLive, invoke, provider, providerSessionId])

  const stopJob = async (job: ComputeJob): Promise<void> => {
    setActionError(null)
    const response = await invoke(
      'job',
      jobParams(provider, providerSessionId, { op: 'stop', jobId: job.id })
    )
    if (!response.ok) {
      setActionError(response.error.message)
      return
    }
    await loadJobs()
    onChanged()
  }

  return (
    <div className="flex flex-col" data-testid={`compute-jobs-${session.id}`}>
      <button
        type="button"
        className="flex items-center gap-1 px-2 py-1 text-left text-[11px] text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        {translate('auto.components.right.sidebar.compute.jobs', 'Jobs')}
      </button>
      {open ? (
        <div className="flex flex-col gap-1 px-2 pb-2">
          {jobsError ? (
            <p className="text-[11px] text-destructive">{jobsError}</p>
          ) : jobs === null ? (
            <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <LoaderCircle className="size-3 animate-spin" />
              {translate('auto.components.right.sidebar.compute.loadingJobs', 'Loading jobs…')}
            </p>
          ) : jobs.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">
              {translate(
                'auto.components.right.sidebar.compute.noJobs',
                'No jobs on this session.'
              )}
            </p>
          ) : (
            jobs.map((job) => (
              <div key={job.id} className="flex flex-col rounded border border-border/60">
                <div className="flex items-center gap-1.5 px-2 py-1">
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left font-mono text-[10.5px] text-foreground hover:underline"
                    onClick={() =>
                      setSelectedJobId((current) => (current === job.id ? null : job.id))
                    }
                    title={job.command}
                  >
                    {job.command}
                  </button>
                  <span className="shrink-0 text-[10px] text-muted-foreground">{job.status}</span>
                  {job.exitCode !== undefined && job.exitCode !== null ? (
                    <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                      exit {job.exitCode}
                    </span>
                  ) : null}
                  {!TERMINAL_JOB_STATES.has(job.status) ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={translate(
                        'auto.components.right.sidebar.compute.stopJob',
                        'Stop job'
                      )}
                      onClick={() => void stopJob(job)}
                    >
                      <Square className="size-3" />
                    </Button>
                  ) : null}
                </div>
                {selectedJobId === job.id ? (
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap border-t border-border/60 px-2 py-1.5 font-mono text-[10.5px] text-muted-foreground scrollbar-sleek">
                    {logsLoading && logs === ''
                      ? translate(
                          'auto.components.right.sidebar.compute.loadingLogs',
                          'Loading logs…'
                        )
                      : logs ||
                        translate('auto.components.right.sidebar.compute.noLogs', 'No logs yet.')}
                  </pre>
                ) : null}
              </div>
            ))
          )}
          {actionError ? <p className="text-[11px] text-destructive">{actionError}</p> : null}
        </div>
      ) : null}
    </div>
  )
}
