import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveMergeTrain,
  AutoEvolveMergeTrainBatch,
  AutoEvolveMergeTrainIsolatedItem,
  AutoEvolveMergeTrainOp,
  AutoEvolveMergeTrainQueueItem
} from '../../../../shared/auto-evolve-center-types'
import {
  isHistoricalObservation,
  mergeTrainGroupLabel,
  mergeTrainGroups,
  mergeTrainMetrics
} from './auto-evolve-merge-train-model'

function shortSha(value?: string | null): string {
  return typeof value === 'string' && value ? value.slice(0, 8) : '—'
}

function formatObservedAt(value?: number | null): string {
  if (typeof value !== 'number' || value <= 0) return '—'
  const date = new Date(value)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

function MetricCell({
  label,
  value,
  sub,
  valueClassName,
  testId
}: {
  label: string
  value: React.ReactNode
  sub?: string
  valueClassName?: string
  testId?: string
}): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 px-4 py-3">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span
        data-testid={testId}
        className={cn(
          'text-lg font-semibold tabular-nums text-foreground',
          valueClassName
        )}
      >
        {value}
      </span>
      {sub ? <span className="truncate text-[11px] text-muted-foreground">{sub}</span> : null}
    </div>
  )
}

function BatchCard({ batch }: { batch: AutoEvolveMergeTrainBatch }): React.JSX.Element {
  const speculative = batch.speculative === true
  return (
    <div
      className={cn(
        'ae-inner flex flex-col gap-1.5 rounded-[var(--radius-sm)] p-2.5',
        speculative && 'opacity-90'
      )}
      data-testid="merge-train-batch"
    >
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className={cn('ae-pill ae-pill--xs', speculative ? 'ae-pill--info' : 'ae-pill--success')}>
          {speculative
            ? translate('auto.components.auto-evolve-center.train.speculative', 'Speculative')
            : translate('auto.components.auto-evolve-center.train.batch', 'Batch')}
        </span>
        <span className="font-medium text-foreground">#{batch.batchIndex ?? '—'}</span>
        <span className="text-muted-foreground tabular-nums">
          {translate('auto.components.auto-evolve-center.train.base', 'base')} {shortSha(batch.baseSha)}
        </span>
        <span className="text-muted-foreground tabular-nums">
          {translate('auto.components.auto-evolve-center.train.tip', 'tip')} {shortSha(batch.tipSha)}
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {(batch.candidates ?? []).map((car, index) => (
          <span
            key={`${car.postId ?? car.sourceSha ?? index}`}
            className="ae-pill ae-pill--xs ae-pill--neutral"
            title={car.sourceBranch ?? undefined}
          >
            {car.prIndex != null ? `PR #${car.prIndex}` : (car.postId ?? '—')}
          </span>
        ))}
      </div>
      {batch.conflictFiles && batch.conflictFiles.length > 0 ? (
        <div className="text-[11px] text-[color:var(--status-danger)]">
          {translate('auto.components.auto-evolve-center.train.conflictFiles', 'Conflicts')}:{' '}
          {batch.conflictFiles.join(', ')}
        </div>
      ) : null}
    </div>
  )
}

function QueueRow({
  item,
  onRemove
}: {
  item: AutoEvolveMergeTrainQueueItem
  onRemove?: () => void
}): React.JSX.Element {
  const [confirming, setConfirming] = useState(false)
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-3 py-2 text-xs" data-testid="merge-train-queue-row">
      <span className="ae-pill ae-pill--xs ae-pill--neutral">
        {item.prIndex != null ? `PR #${item.prIndex}` : translate('auto.components.auto-evolve-center.train.queued', 'Queued')}
      </span>
      <div className="min-w-0">
        <div className="truncate text-foreground">{item.sourceBranch ?? item.taskKey ?? '—'}</div>
        <div className="truncate text-[11px] text-muted-foreground tabular-nums">
          {translate('auto.components.auto-evolve-center.train.reviewedHead', 'reviewedHead')} {shortSha(item.reviewedHead ?? item.sourceSha)}
          {item.baseRef ? ` · ${item.baseRef}` : ''}
        </div>
      </div>
      {onRemove ? (
        <Button
          type="button"
          size="xs"
          variant={confirming ? 'secondary' : 'ghost'}
          onClick={() => (confirming ? onRemove() : setConfirming(true))}
        >
          {confirming
            ? translate('auto.components.auto-evolve-center.train.confirmRemove', 'Confirm removal')
            : translate('auto.components.auto-evolve-center.train.remove', 'Remove')}
        </Button>
      ) : null}
    </div>
  )
}

function IsolatedRow({
  item,
  onRerun
}: {
  item: AutoEvolveMergeTrainIsolatedItem
  onRerun?: () => void
}): React.JSX.Element {
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-3 py-2 text-xs" data-testid="merge-train-isolated-row">
      <span className="ae-pill ae-pill--xs ae-pill--warning">{item.code ?? 'isolated'}</span>
      <div className="min-w-0">
        <div className="truncate text-foreground">
          {item.prIndex != null ? `PR #${item.prIndex}` : (item.taskKey ?? '—')}
        </div>
        <div className="truncate text-[11px] text-muted-foreground tabular-nums">
          {shortSha(item.reviewedHead ?? item.sourceSha)}
          {item.conflicts && item.conflicts.length > 0 ? ` · ${item.conflicts.join(', ')}` : ''}
        </div>
      </div>
      {onRerun ? (
        <Button type="button" size="xs" variant="ghost" onClick={onRerun}>
          {translate('auto.components.auto-evolve-center.train.rerun', 'Rerun verification')}
        </Button>
      ) : null}
    </div>
  )
}

function trainStateLabel(train: AutoEvolveMergeTrain): string {
  switch (train.state) {
    case 'running':
      return translate('auto.components.auto-evolve-center.train.state.running', 'Train running')
    case 'paused':
      return translate('auto.components.auto-evolve-center.train.state.paused', 'Train paused')
    case 'disabled':
      return translate('auto.components.auto-evolve-center.train.state.disabled', 'Train disabled')
    case 'error':
      return translate('auto.components.auto-evolve-center.train.state.error', 'Needs configuration')
    default:
      return translate('auto.components.auto-evolve-center.train.state.idle', 'Idle')
  }
}

/**
 * AD9 (issue #717) Merge Train sub-view. Read-only: it renders the last backend
 * projection and offers a refresh. Controlled operations are rendered only when
 * the server projection lists them in `operations`, and the server re-checks
 * policy/target/generation on every call, so the UI cannot bypass policy.
 * Batches/verifier slots are labelled historical.
 */
export function MergeTrainView({
  snapshot,
  onRefresh,
  onOperation,
  selectedKey = null,
  onSelect
}: {
  snapshot: AutoEvolveCenterSnapshot
  onRefresh?: () => void
  onOperation?: (
    op: AutoEvolveMergeTrainOp,
    payload: {
      repo: string
      targetBranch: string
      generation?: number
      policyRevision?: number
      taskKey?: string
      requestKey?: string
    }
  ) => void
  /** Controlled repo/branch selection so the nav badge follows the branch. */
  selectedKey?: string | null
  onSelect?: (key: string) => void
}): React.JSX.Element {
  const [selected, setSelected] = useState<string | null>(null)
  const groups = mergeTrainGroups(snapshot)
  if (groups.length === 0) {
    return (
      <div className="p-6 text-sm text-muted-foreground" data-testid="merge-train-empty">
        {translate(
          'auto.components.auto-evolve-center.train.empty',
          'No Merge Train is enabled and no merge queue exists.'
        )}
      </div>
    )
  }
  const active = groups.find(
    (group) => group.key === (selectedKey ?? selected)
  ) ?? groups[0]
  const train = active.train
  const metrics = mergeTrainMetrics(train)
  const historical = isHistoricalObservation(train)
  const isolated = train.isolated ?? []
  const queue = train.queue ?? []
  const batches = train.batches ?? []
  const inFlight = train.inFlightBatches ?? []
  const liveBatches = inFlight.length > 0
  const shownBatches = liveBatches ? inFlight : batches
  const pool = train.verifierPool ?? []
  const ledger = train.ledger ?? []
  const guardrails = train.guardrails ?? {}
  const operations = new Set(train.operations ?? [])
  const trainScope: {
    repo: string
    targetBranch: string
    policyRevision?: number
  } = {
    repo: train.repo ?? '',
    targetBranch: train.targetBranch ?? '',
    ...(train.policyRevision != null ? { policyRevision: train.policyRevision } : {})
  }
  const rowScope = (item: {
    taskKey?: string | null
    requestKey?: string | null
    generation?: number | null
  }) => ({
    ...trainScope,
    ...(item.generation != null ? { generation: item.generation } : {}),
    ...(item.taskKey ? { taskKey: item.taskKey } : {}),
    ...(item.requestKey ? { requestKey: item.requestKey } : {})
  })

  return (
    <div className="flex flex-col gap-4" data-testid="merge-train-view">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {groups.length > 1 ? (
          <select
            aria-label={translate('auto.components.auto-evolve-center.train.scope', 'Repo / target branch')}
            className="h-8 rounded-[var(--radius-sm)] border border-[var(--ae-line)] bg-transparent px-2 text-xs text-foreground"
            value={active.key}
            onChange={(event) => {
              setSelected(event.target.value)
              onSelect?.(event.target.value)
            }}
          >
            {groups.map((group) => (
              <option key={group.key} value={group.key}>
                {mergeTrainGroupLabel(group)}
              </option>
            ))}
          </select>
        ) : (
          <strong className="text-sm text-foreground">{mergeTrainGroupLabel(active)}</strong>
        )}
        <span
          className={cn(
            'ae-pill ae-pill--xs',
            train.state === 'running'
              ? 'ae-pill--success'
              : train.state === 'error'
                ? 'ae-pill--warning'
                : 'ae-pill--neutral'
          )}
        >
          {trainStateLabel(train)}
        </span>
        <span className="tabular-nums">
          {translate('auto.components.auto-evolve-center.train.mainSha', 'main')} {shortSha(train.mainSha)}
        </span>
        {historical ? (
          <span className="tabular-nums">
            {translate('auto.components.auto-evolve-center.train.observed', 'observed')}{' '}
            {formatObservedAt(train.observedAt)}
          </span>
        ) : null}
        {onRefresh ? (
          <Button type="button" size="xs" variant="secondary" className="ml-auto" onClick={onRefresh}>
            {translate('auto.components.auto-evolve-center.train.refresh', 'Refresh')}
          </Button>
        ) : null}
        {onOperation && operations.has('pause') ? (
          <Button type="button" size="xs" variant="secondary" onClick={() => onOperation('pause', trainScope)}>
            {translate('auto.components.auto-evolve-center.train.pause', 'Pause train')}
          </Button>
        ) : null}
        {onOperation && operations.has('resume') ? (
          <Button type="button" size="xs" variant="secondary" onClick={() => onOperation('resume', trainScope)}>
            {translate('auto.components.auto-evolve-center.train.resume', 'Resume train')}
          </Button>
        ) : null}
      </div>

      {train.error ? (
        <div className="ae-card rounded-[var(--radius)] px-3 py-2 text-xs text-[color:var(--status-warning)]" data-testid="merge-train-error">
          {train.error}
        </div>
      ) : null}

      <section className="ae-card grid grid-cols-2 overflow-hidden rounded-[var(--radius)] lg:grid-cols-4" aria-label={translate('auto.components.auto-evolve-center.train.metrics', 'Merge Train metrics')}>
        <MetricCell
          label={translate('auto.components.auto-evolve-center.train.merged', 'Merged (last tick)')}
          value={metrics.merged ?? '—'}
          valueClassName="[color:var(--status-success)]"
        />
        <MetricCell
          label={translate('auto.components.auto-evolve-center.train.queued', 'Queued')}
          value={metrics.pending}
          sub={translate('auto.components.auto-evolve-center.train.serialNote', 'PRs merge serially')}
          testId="merge-train-metric-queued"
        />
        <MetricCell
          label={translate('auto.components.auto-evolve-center.train.isolated', 'Isolated')}
          value={metrics.isolated}
          valueClassName={metrics.isolated > 0 ? '[color:var(--status-warning)]' : undefined}
        />
        <MetricCell
          label={translate('auto.components.auto-evolve-center.train.verifiers', 'Verifier slots')}
          value={pool.length > 0 ? `${metrics.verifierBusy}/${metrics.verifierTotal}` : '—'}
          sub={translate('auto.components.auto-evolve-center.train.historical', 'as of last tick')}
        />
      </section>

      {isolated.length > 0 ? (
        <div className="ae-card rounded-[var(--radius)] px-3 py-2 text-xs" data-testid="merge-train-isolation-banner">
          <span className="ae-pill ae-pill--warning ae-pill--xs">
            {translate('auto.components.auto-evolve-center.train.isolation', 'Isolation')}
          </span>{' '}
          {isolated[0].code ?? '—'}
          {isolated[0].prIndex != null ? ` · PR #${isolated[0].prIndex}` : ''}
        </div>
      ) : null}

      <div className="grid min-h-0 gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
        <div className="flex min-w-0 flex-col gap-4">
          <section className="ae-card flex flex-col overflow-hidden rounded-[var(--radius)]">
            <div className="ae-hairline-b flex items-center justify-between px-3 py-2 text-xs">
              <span className="font-medium text-foreground">
                {translate('auto.components.auto-evolve-center.train.batches', 'Verification batches')}
              </span>
              <span className="text-muted-foreground">
                {liveBatches
                  ? translate('auto.components.auto-evolve-center.train.live', 'live')
                  : translate('auto.components.auto-evolve-center.train.batchesNote', 'last tick observation')}
              </span>
            </div>
            <div className="flex flex-col gap-2 p-2.5" data-testid="merge-train-batches">
              {shownBatches.length > 0 ? (
                shownBatches.map((batch, index) => (
                  <BatchCard key={`${batch.batchIndex ?? index}`} batch={batch} />
                ))
              ) : (
                <div className="px-1 py-2 text-[11px] text-muted-foreground">
                  {translate(
                    'auto.components.auto-evolve-center.train.noBatches',
                    'No board batches observed. Auto Evolve PRs publish serially through the hosted merge API.'
                  )}
                </div>
              )}
            </div>
          </section>

          <section className="ae-card flex flex-col overflow-hidden rounded-[var(--radius)]">
            <div className="ae-hairline-b flex items-center justify-between px-3 py-2 text-xs">
              <span className="font-medium text-foreground">
                {translate('auto.components.auto-evolve-center.train.queue', 'Queue & isolation')}
              </span>
              <span className="text-muted-foreground tabular-nums">
                {queue.length + isolated.length}
              </span>
            </div>
            <div className="flex flex-col divide-y divide-[var(--ae-line)]" data-testid="merge-train-rows">
              {isolated.map((item, index) => (
                <IsolatedRow
                  key={`iso-${item.taskKey ?? index}`}
                  item={item}
                  onRerun={
                    onOperation && operations.has('rerun')
                      ? () => onOperation('rerun', rowScope(item))
                      : undefined
                  }
                />
              ))}
              {queue.map((item, index) => (
                <QueueRow
                  key={`q-${item.taskKey ?? index}`}
                  item={item}
                  onRemove={
                    onOperation && operations.has('remove')
                      ? () => onOperation('remove', rowScope(item))
                      : undefined
                  }
                />
              ))}
              {queue.length + isolated.length === 0 ? (
                <div className="px-3 py-3 text-[11px] text-muted-foreground">
                  {translate('auto.components.auto-evolve-center.train.queueEmpty', 'Queue is empty.')}
                </div>
              ) : null}
            </div>
          </section>
        </div>

        <aside className="flex min-w-0 flex-col gap-4">
          <section className="ae-card flex flex-col gap-2 rounded-[var(--radius)] p-3 text-xs" data-testid="merge-train-guardrails">
            <span className="font-medium text-foreground">
              {translate('auto.components.auto-evolve-center.train.guardrails', 'Guardrails & policy')}
            </span>
            <dl className="flex flex-col gap-1">
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">{translate('auto.components.auto-evolve-center.train.integration', 'Integration')}</dt>
                <dd className="text-foreground">{guardrails.integration ?? '—'}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">{translate('auto.components.auto-evolve-center.train.allowMerge', 'allow.merge')}</dt>
                <dd className="text-foreground">{guardrails.allowMerge ? 'yes' : 'no'}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">{translate('auto.components.auto-evolve-center.train.allowCreatePr', 'allow.createPr')}</dt>
                <dd className="text-foreground">{guardrails.allowCreatePr ? 'yes' : 'no'}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">{translate('auto.components.auto-evolve-center.train.batchSize', 'batch / spec / verifiers')}</dt>
                <dd className="text-foreground tabular-nums">
                  {guardrails.batchSize ?? '—'} / {guardrails.maxSpeculativeBatches ?? '—'} /{' '}
                  {guardrails.verifierConcurrency ?? '—'}
                </dd>
              </div>
            </dl>
          </section>

          <section className="ae-card flex flex-col gap-2 rounded-[var(--radius)] p-3 text-xs" data-testid="merge-train-pool">
            <div className="flex items-center justify-between">
              <span className="font-medium text-foreground">
                {translate('auto.components.auto-evolve-center.train.pool', 'Verifier Pool')}
              </span>
              <span className="text-muted-foreground">
                {train.phase === 'verifying'
                  ? translate('auto.components.auto-evolve-center.train.live', 'live')
                  : translate('auto.components.auto-evolve-center.train.historical', 'as of last tick')}
              </span>
            </div>
            {pool.length > 0 ? (
              <ul className="flex flex-col gap-1">
                {pool.map((slot, index) => (
                  <li key={`${slot.verifierId ?? index}`} className="flex items-center justify-between gap-2">
                    <span className="text-foreground">{slot.verifierId ?? `verifier-${index}`}</span>
                    <span className="text-muted-foreground">
                      {slot.healthy === false
                        ? translate('auto.components.auto-evolve-center.train.unhealthy', 'unhealthy')
                        : slot.inUse
                          ? translate('auto.components.auto-evolve-center.train.busy', 'in use')
                          : translate('auto.components.auto-evolve-center.train.free', 'idle')}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <span className="text-[11px] text-muted-foreground">
                {translate('auto.components.auto-evolve-center.train.noPool', 'No board verifier pool observed.')}
              </span>
            )}
          </section>

          <section className="ae-card flex min-h-0 flex-col gap-2 rounded-[var(--radius)] p-3 text-xs" data-testid="merge-train-ledger">
            <div className="flex items-center justify-between">
              <span className="font-medium text-foreground">
                {translate('auto.components.auto-evolve-center.train.ledger', 'Ledger')}
              </span>
              <span className="text-muted-foreground">integrator.jsonl</span>
            </div>
            {ledger.length > 0 ? (
              <ul className="flex flex-col gap-1">
                {ledger.slice(-8).reverse().map((event, index) => (
                  <li key={index} className="truncate text-muted-foreground">
                    <span className="text-foreground">{String(event.type ?? 'event')}</span>
                    {event.prIndex != null ? ` · PR #${String(event.prIndex)}` : ''}
                    {event.sourceSha != null ? ` · ${shortSha(String(event.sourceSha))}` : ''}
                    {event.reason != null ? ` · ${String(event.reason)}` : ''}
                  </li>
                ))}
              </ul>
            ) : (
              <span className="text-[11px] text-muted-foreground">
                {translate('auto.components.auto-evolve-center.train.noLedger', 'No ledger events yet.')}
              </span>
            )}
          </section>
        </aside>
      </div>
    </div>
  )
}
