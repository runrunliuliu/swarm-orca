import { useEffect, useState } from 'react'
import { KeyRound, LoaderCircle, RefreshCw, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { ComputeInvokeResponse, ComputeSession } from '../../../../shared/compute-types'
import { ComputeGuardrailsSection } from './ComputeGuardrailsSection'
import { ComputeSessionJobs } from './ComputeSessionJobs'
import {
  formatSessionAge,
  isLiveSession,
  isRecord,
  providerCapabilities,
  type ComputeInvoke,
  type ComputeProviderRuntime,
  type ComputeProviderView
} from './compute-panel-model'
import { useComputePanel } from './use-compute-panel'

function sessionOwnerLabel(session: ComputeSession): string {
  const owner = session.owner
  if (!owner) {
    return ''
  }
  return [owner.worktreeId, owner.runId, owner.taskId].filter(Boolean).join(' · ')
}

function ProviderCard({
  provider,
  runtime,
  invoke,
  now,
  onChanged
}: {
  provider: ComputeProviderView
  runtime: ComputeProviderRuntime | undefined
  invoke: ComputeInvoke
  now: number
  onChanged: () => void
}): React.JSX.Element {
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const capabilities = providerCapabilities(provider)
  const auth = runtime?.auth
  const needsAuth =
    runtime?.authErrorCode === 'AUTH_REQUIRED' ||
    auth?.status === 'unauthenticated' ||
    auth?.status === 'logged_out'
  const quota = runtime?.quota

  const runAction = async (
    key: string,
    call: () => Promise<ComputeInvokeResponse>
  ): Promise<ComputeInvokeResponse | null> => {
    setBusy(key)
    setActionError(null)
    try {
      const response = await call()
      if (!response.ok) {
        setActionError(response.error.message)
      }
      return response
    } finally {
      setBusy(null)
      onChanged()
    }
  }

  const signIn = (): void => {
    void runAction('auth', () => invoke('auth', { provider: provider.id, action: 'login' })).then(
      (response) => {
        if (!response?.ok || !isRecord(response.result)) {
          return
        }
        const loginUrl = response.result.loginUrl
        if (typeof loginUrl === 'string' && loginUrl.length > 0) {
          void window.api?.shell?.openUrl?.(loginUrl)
        }
      }
    )
  }

  const stopSession = (session: ComputeSession): void => {
    void runAction(`down:${session.id}`, () =>
      invoke('down', {
        provider: provider.id,
        providerSessionId: session.providerSessionId
      })
    )
  }

  return (
    <section
      className="flex flex-col gap-2 rounded-md border border-border/60 p-2.5"
      data-testid={`compute-provider-${provider.id}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="truncate text-[12px] font-semibold text-foreground">
            {provider.manifest.displayName || provider.id}
          </h3>
          <span className="shrink-0 text-[10px] text-muted-foreground">{provider.id}</span>
        </div>
        {needsAuth ? (
          <Button size="xs" variant="outline" disabled={busy === 'auth'} onClick={signIn}>
            {busy === 'auth' ? (
              <LoaderCircle className="size-3 animate-spin" />
            ) : (
              <KeyRound className="size-3" />
            )}
            {translate('auto.components.right.sidebar.compute.signIn', 'Sign in')}
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
        {auth?.status ? <span>{auth.status}</span> : null}
        {auth?.account ? <span className="truncate">{auth.account}</span> : null}
        {runtime?.authError && !needsAuth ? (
          <span className="text-destructive">{runtime.authError}</span>
        ) : null}
        {quota ? (
          <span className="tabular-nums">
            {translate('auto.components.right.sidebar.compute.quota', 'Quota')}:{' '}
            {quota.remaining ?? '—'}
            {quota.unit ? ` ${quota.unit}` : ''}
            {quota.limit !== null && quota.limit !== undefined ? ` / ${quota.limit}` : ''}
          </span>
        ) : runtime?.quotaError ? (
          <span className="text-destructive">{runtime.quotaError}</span>
        ) : null}
      </div>

      {runtime?.listError ? (
        <p className="text-[11px] text-destructive">{runtime.listError}</p>
      ) : (runtime?.sessions ?? []).length === 0 ? (
        <p className="text-[11px] text-muted-foreground">
          {translate('auto.components.right.sidebar.compute.noSessions', 'No sessions.')}
        </p>
      ) : (
        <div className="flex flex-col gap-1">
          {(runtime?.sessions ?? []).map((session) => {
            const owner = sessionOwnerLabel(session)
            const age = formatSessionAge(session.createdAt, now)
            return (
              <div
                key={session.id}
                className="flex flex-col rounded border border-border/50"
                data-testid={`compute-session-${session.id}`}
              >
                <div className="flex items-center gap-1.5 px-2 py-1.5">
                  <span
                    className={`size-1.5 shrink-0 rounded-full ${
                      isLiveSession(session) ? 'bg-status-success' : 'bg-muted-foreground/50'
                    }`}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">
                    {session.providerSessionId}
                  </span>
                  {session.tier ? (
                    <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                      {session.tier}
                    </span>
                  ) : null}
                  <span className="shrink-0 text-[10px] text-muted-foreground">
                    {session.state}
                    {age ? ` · ${age}` : ''}
                  </span>
                  {session.keepAlive ? (
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      {translate('auto.components.right.sidebar.compute.keepAlive', 'keepAlive')}
                    </span>
                  ) : null}
                  {isLiveSession(session) ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={translate(
                        'auto.components.right.sidebar.compute.stopSession',
                        'Stop session'
                      )}
                      disabled={busy === `down:${session.id}`}
                      onClick={() => stopSession(session)}
                    >
                      {busy === `down:${session.id}` ? (
                        <LoaderCircle className="size-3 animate-spin" />
                      ) : (
                        <Square className="size-3" />
                      )}
                    </Button>
                  ) : null}
                </div>
                {owner ? (
                  <div className="truncate px-2 pb-1 font-mono text-[10px] text-muted-foreground">
                    {owner}
                  </div>
                ) : null}
                {capabilities?.supports.jobs !== false ? (
                  <ComputeSessionJobs
                    provider={provider.id}
                    session={session}
                    invoke={invoke}
                    onChanged={onChanged}
                  />
                ) : null}
              </div>
            )
          })}
        </div>
      )}
      {actionError ? <p className="text-[11px] text-destructive">{actionError}</p> : null}
    </section>
  )
}

/**
 * Right-sidebar Compute panel (#742 Phase 3): provider auth/quota header,
 * per-provider session list with stop, per-session jobs with live log tail,
 * and the guardrails editor. Polls while visible; all provider calls go
 * through the `compute:invoke` IPC envelope.
 */
export function ComputePanel({ isVisible }: { isVisible: boolean }): React.JSX.Element {
  const { snapshot, loading, error, refresh, invoke } = useComputePanel(isVisible)
  const [now, setNow] = useState(() => Date.now())

  // Session ages only need minute granularity; tick on the data poll's sibling
  // cadence while the panel is visible.
  useEffect(() => {
    if (!isVisible) {
      return
    }
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [isVisible])

  if (!invoke) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-muted-foreground">
        {translate('auto.components.right.sidebar.compute.unavailable', 'Compute is unavailable.')}
      </div>
    )
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 scrollbar-sleek"
      data-testid="right-sidebar-compute"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          {translate('auto.components.right.sidebar.compute.title', 'Compute')}
        </span>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => void refresh()}
          aria-label={translate('auto.components.right.sidebar.compute.refresh', 'Refresh')}
        >
          <RefreshCw className="size-3" />
        </Button>
      </div>

      {loading && !snapshot ? (
        <p className="flex items-center justify-center gap-1.5 py-6 text-xs text-muted-foreground">
          <LoaderCircle className="size-3 animate-spin" />
          {translate('auto.components.right.sidebar.compute.loading', 'Loading compute…')}
        </p>
      ) : error && !snapshot ? (
        <p className="py-4 text-center text-xs text-destructive">{error}</p>
      ) : !snapshot || snapshot.providers.length === 0 ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground"
          data-testid="compute-empty"
        >
          <p>
            {translate(
              'auto.components.right.sidebar.compute.noProviders',
              'No compute providers installed.'
            )}
          </p>
          <p className="text-[11px]">
            {translate(
              'auto.components.right.sidebar.compute.noProvidersHint',
              'Install a provider under ~/.orca/compute/providers/<id>/provider.json.'
            )}
          </p>
          {snapshot?.problems.map((problem) => (
            <p key={problem.dir} className="text-[11px] text-destructive">
              {problem.dir}: {problem.message}
            </p>
          ))}
        </div>
      ) : (
        <>
          {error ? <p className="text-[11px] text-destructive">{error}</p> : null}
          {snapshot.providers.map((provider) => (
            <ProviderCard
              key={provider.id}
              provider={provider}
              runtime={snapshot.runtime[provider.id]}
              invoke={invoke}
              now={now}
              onChanged={() => void refresh()}
            />
          ))}
          {snapshot.problems.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              {snapshot.problems.map((problem) => (
                <p key={problem.dir} className="text-[11px] text-destructive">
                  {problem.dir}: {problem.message}
                </p>
              ))}
            </div>
          ) : null}
          <ComputeGuardrailsSection
            providers={snapshot.providers}
            guardrails={snapshot.guardrails}
            invoke={invoke}
            onChanged={() => void refresh()}
          />
        </>
      )}
    </div>
  )
}

export default ComputePanel
